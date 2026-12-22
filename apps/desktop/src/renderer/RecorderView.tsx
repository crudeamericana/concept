import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CameraBubbleState,
  CaptureMode,
  CaptureRegion,
  CaptureSource,
  CountdownSeconds,
  HudAction,
  LocalRecording,
  RecorderPhase,
} from '@yarn/shared';
import { createScreenAndBubbleCompositor, type CompositorHandle } from './compositor.js';
import { PermissionsBanner } from './PermissionsBanner.js';

interface RecorderViewProps {
  onRecordingSaved: (rec: LocalRecording) => void;
  onBusyChange?: (busy: boolean) => void;
}

function formatTimer(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function pickRecorderMimeType(stream: MediaStream): string | undefined {
  const hasAudio = stream.getAudioTracks().length > 0;
  const candidates = hasAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return candidates.find((c) => MediaRecorder.isTypeSupported(c));
}

export function RecorderView({ onRecordingSaved, onBusyChange }: RecorderViewProps) {
  const api = window.yarn;
  const isWindows = api?.platform === 'win32';
  const [captureMode, setCaptureMode] = useState<CaptureMode>('screen');
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [region, setRegion] = useState<CaptureRegion | null>(null);

  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState('');
  const [includeMic, setIncludeMic] = useState(true);
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [includeSystemAudio, setIncludeSystemAudio] = useState(isWindows);
  const [countdownSec, setCountdownSec] = useState<CountdownSeconds>(3);

  const [bubble, setBubble] = useState<CameraBubbleState>({
    visible: false,
    normX: 0.88,
    normY: 0.82,
    normSize: 0.22,
    mirrored: true,
  });

  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [starting, setStarting] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [countdownRemaining, setCountdownRemaining] = useState(0);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [statusMessage, setStatusMessage] = useState('Nothing uploads until you choose to share.');

  const recorderRef = useRef<MediaRecorder | null>(null);
  const compositorRef = useRef<CompositorHandle | null>(null);
  const streamsRef = useRef<MediaStream[]>([]);
  const sessionIdRef = useRef('');
  const segmentIndexRef = useRef(0);
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const writeErrorRef = useRef<string | null>(null);
  const elapsedAccumRef = useRef(0);
  const segmentStartedAtRef = useRef(0);
  const phaseRef = useRef<RecorderPhase>('idle');
  const startingRef = useRef(false);
  const captureGenRef = useRef(0);
  const mutedRef = useRef(false);
  const countdownTimerRef = useRef<number | null>(null);
  const discardConfirmTimerRef = useRef<number | null>(null);

  const setPhaseSync = useCallback(
    (next: RecorderPhase) => {
      phaseRef.current = next;
      setPhase(next);
      onBusyChange?.(next !== 'idle' || startingRef.current);
    },
    [onBusyChange]
  );

  const setStartingSync = useCallback(
    (next: boolean) => {
      startingRef.current = next;
      setStarting(next);
      onBusyChange?.(phaseRef.current !== 'idle' || next);
    },
    [onBusyChange]
  );

  const setMutedSync = useCallback((next: boolean) => {
    mutedRef.current = next;
    setMuted(next);
  }, []);

  const syncHud = useCallback(
    (next: {
      phase: RecorderPhase;
      elapsedMs: number;
      countdownRemaining: number;
      segmentCount: number;
      muted: boolean;
    }) => {
      void api?.updateHudState(next);
    },
    [api]
  );

  const refreshDevicesAndSources = useCallback(async () => {
    if (api) {
      try {
        const list = await api.listCaptureSources();
        setSources(list);
        if (list[0]) {
          setSelectedSourceId((prev) =>
            prev && list.some((s) => s.id === prev) ? prev : list[0]!.id
          );
        }
      } catch (err) {
        setStatusMessage(
          `Could not list screens/windows: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter((d) => d.kind === 'audioinput');
      setMics(audioInputs);
      if (audioInputs[0]) {
        setSelectedMicId((prev) =>
          prev && audioInputs.some((d) => d.deviceId === prev) ? prev : audioInputs[0]!.deviceId
        );
      }
    } catch {
      // Headless or permission-pending environment
    }
  }, [api]);

  useEffect(() => {
    void refreshDevicesAndSources();
    if (!api) return;
    void api.getCameraBubbleState().then(setBubble);
    const unsubBubble = api.onCameraBubbleChanged((next) => {
      setBubble(next);
      compositorRef.current?.updateBubble(next);
    });
    return () => unsubBubble();
  }, [api, refreshDevicesAndSources]);

  // Keep selectedSourceId aligned when switching between Full Display / Single Window / Custom Region
  useEffect(() => {
    const filtered =
      captureMode === 'window'
        ? sources.filter((s) => s.kind === 'window')
        : sources.filter((s) => s.kind === 'screen');
    if (filtered.length > 0 && !filtered.some((s) => s.id === selectedSourceId)) {
      setSelectedSourceId(filtered[0]!.id);
    }
  }, [captureMode, sources, selectedSourceId]);

  // Live timer + mic VU meter polling during recording/paused
  useEffect(() => {
    if (phase !== 'recording' && phase !== 'paused') {
      setMicLevel(0);
      return;
    }

    const id = window.setInterval(() => {
      const currentElapsed =
        phaseRef.current === 'recording'
          ? elapsedAccumRef.current + (Date.now() - segmentStartedAtRef.current)
          : elapsedAccumRef.current;
      setElapsedMs(currentElapsed);
      setMicLevel(compositorRef.current?.getMicLevel() ?? 0);
      syncHud({
        phase: phaseRef.current,
        elapsedMs: currentElapsed,
        countdownRemaining: 0,
        segmentCount: segmentIndexRef.current + 1,
        muted: mutedRef.current,
      });
    }, 100);

    return () => window.clearInterval(id);
  }, [phase, syncHud]);

  const cleanupStreams = useCallback(() => {
    compositorRef.current?.stop();
    compositorRef.current = null;
    for (const s of streamsRef.current) {
      s.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    }
    streamsRef.current = [];
  }, []);

  // Ensure timers & hardware streams are released if the window closes
  useEffect(() => {
    return () => {
      if (countdownTimerRef.current !== null) window.clearInterval(countdownTimerRef.current);
      if (discardConfirmTimerRef.current !== null) window.clearTimeout(discardConfirmTimerRef.current);
      cleanupStreams();
    };
  }, [cleanupStreams]);

  const startMediaRecorderSegment = useCallback(
    (stream: MediaStream, segIdx: number) => {
      if (!api) return;
      const mimeType = pickRecorderMimeType(stream);
      const options: MediaRecorderOptions = { videoBitsPerSecond: 4_500_000 };
      if (mimeType) options.mimeType = mimeType;

      const rec = new MediaRecorder(stream, options);
      const activeSessionId = sessionIdRef.current;

      rec.ondataavailable = (evt) => {
        if (evt.data.size > 0) {
          const blob = evt.data;
          writeChainRef.current = writeChainRef.current
            .catch(() => undefined)
            .then(async () => {
              const buf = await blob.arrayBuffer();
              await api.appendSegmentChunk(activeSessionId, segIdx, new Uint8Array(buf));
            })
            .catch((err) => {
              writeErrorRef.current = err instanceof Error ? err.message : String(err);
            });
        }
      };

      rec.onerror = () => {
        writeErrorRef.current = 'MediaRecorder encountered an encoding error.';
      };

      rec.start(1000);
      recorderRef.current = rec;
      segmentStartedAtRef.current = Date.now();
    },
    [api]
  );

  const stopActiveSegment = useCallback(async () => {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, 4000);
        rec.onstop = finish;
        try {
          rec.stop();
        } catch {
          finish();
        }
      });
    }
    await writeChainRef.current.catch(() => undefined);
    writeChainRef.current = Promise.resolve();
  }, []);

  const stopAndSaveRef = useRef<() => Promise<void>>(async () => undefined);

  const beginCaptureNow = useCallback(async () => {
    if (!api) return;
    const filteredSources =
      captureMode === 'window'
        ? sources.filter((s) => s.kind === 'window')
        : sources.filter((s) => s.kind === 'screen');
    const sourceId =
      selectedSourceId && filteredSources.some((s) => s.id === selectedSourceId)
        ? selectedSourceId
        : filteredSources[0]?.id ?? sources[0]?.id;

    if (!sourceId) {
      setPhaseSync('idle');
      setStartingSync(false);
      await api.setHudVisible(false);
      setStatusMessage('Select a display or window to record.');
      return;
    }

    const myGen = ++captureGenRef.current;
    setStartingSync(true);
    const localStreams: MediaStream[] = [];
    const effectiveSystemAudio = isWindows && includeSystemAudio;

    try {
      setStatusMessage('Initializing capture streams…');
      await api.selectCaptureSource(sourceId, effectiveSystemAudio);

      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: effectiveSystemAudio,
      });
      localStreams.push(screenStream);
      if (myGen !== captureGenRef.current) {
        localStreams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
        return;
      }

      let cameraStream: MediaStream | null = null;
      if (bubble.visible) {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { width: 480, height: 480 },
          audio: false,
        });
        localStreams.push(cameraStream);
        if (myGen !== captureGenRef.current) {
          localStreams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
          return;
        }
      }

      let micStream: MediaStream | null = null;
      if (includeMic) {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: selectedMicId ? { deviceId: { exact: selectedMicId } } : true,
          video: false,
        });
        localStreams.push(micStream);
        if (myGen !== captureGenRef.current) {
          localStreams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
          return;
        }
      }

      streamsRef.current = localStreams;
      const compositor = await createScreenAndBubbleCompositor({
        screenStream,
        cameraStream,
        micStream,
        initialBubble: bubble,
        region: captureMode === 'region' ? region : null,
        initialMuted: mutedRef.current,
        fps: 30,
      });
      if (myGen !== captureGenRef.current) {
        compositor.stop();
        cleanupStreams();
        return;
      }
      compositorRef.current = compositor;

      // Auto-save cleanly if the captured window/display is closed mid-recording
      const screenVideoTrack = screenStream.getVideoTracks()[0];
      if (screenVideoTrack) {
        screenVideoTrack.onended = () => {
          if (phaseRef.current === 'recording' || phaseRef.current === 'paused') {
            void stopAndSaveRef.current();
          }
        };
      }

      const sessionId = `rec-${Date.now()}`;
      sessionIdRef.current = sessionId;
      segmentIndexRef.current = 0;
      setSegmentIndex(0);
      elapsedAccumRef.current = 0;
      setElapsedMs(0);
      writeChainRef.current = Promise.resolve();
      writeErrorRef.current = null;
      setConfirmDiscard(false);

      startMediaRecorderSegment(compositor.stream, 0);
      setStartingSync(false);
      setPhaseSync('recording');
      await api.setHudVisible(true);
      syncHud({
        phase: 'recording',
        elapsedMs: 0,
        countdownRemaining: 0,
        segmentCount: 1,
        muted: mutedRef.current,
      });
      setStatusMessage('Recording locally (crash-safe segments)…');
    } catch (err) {
      localStreams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      cleanupStreams();
      setStartingSync(false);
      setPhaseSync('idle');
      await api.setHudVisible(false);
      setStatusMessage(`Capture failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [
    api,
    bubble,
    captureMode,
    cleanupStreams,
    includeMic,
    includeSystemAudio,
    isWindows,
    region,
    selectedMicId,
    selectedSourceId,
    setPhaseSync,
    setStartingSync,
    sources,
    startMediaRecorderSegment,
    syncHud,
  ]);

  const startWithCountdown = useCallback(async () => {
    if (!api || phaseRef.current !== 'idle' || startingRef.current) return;
    if (countdownSec === 0) {
      await beginCaptureNow();
      return;
    }

    setPhaseSync('countdown');
    setCountdownRemaining(countdownSec);
    await api.setHudVisible(true);
    syncHud({
      phase: 'countdown',
      elapsedMs: 0,
      countdownRemaining: countdownSec,
      segmentCount: 0,
      muted: mutedRef.current,
    });

    let remaining = countdownSec;
    countdownTimerRef.current = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        if (countdownTimerRef.current !== null) {
          window.clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
        }
        setCountdownRemaining(0);
        void beginCaptureNow();
      } else {
        setCountdownRemaining(remaining);
        syncHud({
          phase: 'countdown',
          elapsedMs: 0,
          countdownRemaining: remaining,
          segmentCount: 0,
          muted: mutedRef.current,
        });
      }
    }, 1000);
  }, [api, beginCaptureNow, countdownSec, setPhaseSync, syncHud]);

  const pauseRecording = useCallback(async () => {
    if (phaseRef.current !== 'recording') return;
    elapsedAccumRef.current += Date.now() - segmentStartedAtRef.current;
    setElapsedMs(elapsedAccumRef.current);
    await stopActiveSegment();
    setPhaseSync('paused');
    syncHud({
      phase: 'paused',
      elapsedMs: elapsedAccumRef.current,
      countdownRemaining: 0,
      segmentCount: segmentIndexRef.current + 1,
      muted: mutedRef.current,
    });
    setStatusMessage(`Paused after segment ${segmentIndexRef.current + 1}. Ready to resume.`);
  }, [setPhaseSync, stopActiveSegment, syncHud]);

  const resumeRecording = useCallback(() => {
    if (phaseRef.current !== 'paused' || !compositorRef.current) return;
    const nextSeg = segmentIndexRef.current + 1;
    segmentIndexRef.current = nextSeg;
    setSegmentIndex(nextSeg);
    startMediaRecorderSegment(compositorRef.current.stream, nextSeg);
    setPhaseSync('recording');
    syncHud({
      phase: 'recording',
      elapsedMs: elapsedAccumRef.current,
      countdownRemaining: 0,
      segmentCount: nextSeg + 1,
      muted: mutedRef.current,
    });
    setStatusMessage(`Recording resumed (segment ${nextSeg + 1})…`);
  }, [setPhaseSync, startMediaRecorderSegment, syncHud]);

  const cancelRecording = useCallback(async () => {
    captureGenRef.current += 1;
    setConfirmDiscard(false);
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    try {
      await stopActiveSegment();
      cleanupStreams();
      if (api && sessionIdRef.current) {
        const sid = sessionIdRef.current;
        sessionIdRef.current = '';
        await api.discardRecordingSession(sid).catch(() => undefined);
      }
      await api?.setHudVisible(false);
    } finally {
      setStartingSync(false);
      setPhaseSync('idle');
      setElapsedMs(0);
      setCountdownRemaining(0);
      setStatusMessage('Recording canceled and discarded.');
    }
  }, [api, cleanupStreams, setPhaseSync, setStartingSync, stopActiveSegment]);

  const restartRecording = useCallback(async () => {
    await cancelRecording();
    await startWithCountdown();
  }, [cancelRecording, startWithCountdown]);

  const stopAndSaveRecording = useCallback(async () => {
    if (!api || (phaseRef.current !== 'recording' && phaseRef.current !== 'paused')) return;
    setConfirmDiscard(false);
    if (phaseRef.current === 'recording') {
      elapsedAccumRef.current += Date.now() - segmentStartedAtRef.current;
    }
    const finalDurationMs = Math.max(500, elapsedAccumRef.current);
    const width = compositorRef.current?.width ?? 1280;
    const height = compositorRef.current?.height ?? 720;
    const fps = compositorRef.current?.fps ?? 30;
    const sid = sessionIdRef.current;

    setPhaseSync('finalizing');
    setStatusMessage('Saving local recording & generating thumbnail…');

    try {
      await stopActiveSegment();
      cleanupStreams();
      await api.setHudVisible(false);

      const saved = await api.finalizeRecording({
        sessionId: sid,
        durationMs: finalDurationMs,
        width,
        height,
        fps,
      });
      sessionIdRef.current = '';
      setPhaseSync('idle');
      setElapsedMs(0);
      setStatusMessage(
        writeErrorRef.current
          ? `Saved "${saved.title}" (warning: ${writeErrorRef.current})`
          : `Saved "${saved.title}" to your local library.`
      );
      onRecordingSaved(saved);
    } catch (err) {
      cleanupStreams();
      await api.setHudVisible(false).catch(() => undefined);
      setPhaseSync('idle');
      setStatusMessage(`Failed to finalize recording: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, cleanupStreams, onRecordingSaved, setPhaseSync, stopActiveSegment]);

  stopAndSaveRef.current = stopAndSaveRecording;

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    setMutedSync(next);
    compositorRef.current?.setMicMuted(next);
  }, [setMutedSync]);

  // Keep latest handlers in a ref so HUD IPC subscription never tears down and drops clicks
  const hudHandlersRef = useRef({
    pauseRecording,
    resumeRecording,
    stopAndSaveRecording,
    restartRecording,
    cancelRecording,
    toggleMute,
  });
  hudHandlersRef.current = {
    pauseRecording,
    resumeRecording,
    stopAndSaveRecording,
    restartRecording,
    cancelRecording,
    toggleMute,
  };

  useEffect(() => {
    if (!api) return;
    const unsub = api.onHudAction((action: HudAction) => {
      const h = hudHandlersRef.current;
      if (action === 'pause') void h.pauseRecording();
      else if (action === 'resume') h.resumeRecording();
      else if (action === 'stop') void h.stopAndSaveRecording();
      else if (action === 'restart') void h.restartRecording();
      else if (action === 'cancel') void h.cancelRecording();
      else if (action === 'toggle-mute') h.toggleMute();
    });
    return () => unsub();
  }, [api]);

  const visibleSources =
    captureMode === 'window'
      ? sources.filter((s) => s.kind === 'window')
      : sources.filter((s) => s.kind === 'screen');

  const isBusy = phase !== 'idle' || starting;

  const secondaryBtnStyle: React.CSSProperties = {
    padding: '7px 12px',
    borderRadius: 8,
    border: '1px solid var(--border-strong)',
    background: 'var(--bg-surface)',
    color: 'var(--ink)',
    fontWeight: 500,
    fontSize: 13,
    cursor: 'pointer',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <PermissionsBanner />
      <section className="yarn-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {(['screen', 'window', 'region'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                disabled={isBusy}
                onClick={() => setCaptureMode(mode)}
                style={{
                  padding: '6px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-strong)',
                  background: captureMode === mode ? 'var(--ink)' : 'var(--bg-surface)',
                  color: captureMode === mode ? 'var(--bg-surface)' : 'var(--ink)',
                  fontWeight: captureMode === mode ? 600 : 400,
                  fontSize: 13,
                  cursor: isBusy ? 'not-allowed' : 'pointer',
                }}
              >
                {mode === 'screen' ? 'Full Display' : mode === 'window' ? 'Single Window' : 'Custom Region'}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void refreshDevicesAndSources()}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Refresh Sources
          </button>
        </div>

        {captureMode === 'region' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '10px 12px',
              background: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              borderRadius: 8,
              marginBottom: 12,
              fontSize: 13,
              color: 'var(--ink)',
            }}
          >
            <span>
              {region
                ? `Selected region: ${Math.round(region.width * 100)}% × ${Math.round(region.height * 100)}% at (${Math.round(region.x * 100)}%, ${Math.round(region.y * 100)}%)`
                : 'No custom region selected yet (defaults to full display until chosen).'}
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={async () => {
                if (!api) return;
                const activeDisplay = sources.find((s) => s.id === selectedSourceId)?.displayId;
                const picked = await api.openRegionSelector(activeDisplay);
                if (picked) setRegion(picked);
              }}
              style={{
                padding: '6px 12px',
                borderRadius: 6,
                border: 'none',
                background: 'var(--accent-solid)',
                color: '#1C1C1E',
                fontWeight: 600,
                fontSize: 12,
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              {region ? 'Change Region' : 'Select Region…'}
            </button>
          </div>
        )}

        {visibleSources.length === 0 ? (
          <div
            style={{
              padding: '24px 16px',
              textAlign: 'center',
              border: '1px dashed var(--border-strong)',
              borderRadius: 8,
              color: 'var(--ink-muted)',
              fontSize: 13,
            }}
          >
            {captureMode === 'window'
              ? 'No capturable application windows found. Open a window and click Refresh Sources.'
              : 'No displays detected yet. Check Screen Recording permissions and click Refresh Sources.'}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))', gap: 10 }}>
            {visibleSources.map((src) => (
              <button
                key={src.id}
                type="button"
                disabled={isBusy}
                onClick={() => setSelectedSourceId(src.id)}
                style={{
                  textAlign: 'left',
                  padding: 8,
                  borderRadius: 8,
                  border: selectedSourceId === src.id ? '2px solid var(--accent-solid)' : '1px solid var(--border-strong)',
                  background: 'var(--bg-surface)',
                  color: 'var(--ink)',
                  cursor: isBusy ? 'not-allowed' : 'pointer',
                }}
              >
                <img src={src.thumbnailDataUrl} alt={src.name} style={{ width: '100%', borderRadius: 4, display: 'block' }} />
                <div style={{ fontSize: 12, marginTop: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {src.name}
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14 }}>
        <section className="yarn-panel">
          <h3 style={{ marginTop: 0, marginBottom: 10, fontSize: 15 }}>Camera Bubble</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              disabled={isBusy}
              title={isBusy ? 'Camera on/off cannot be changed mid-recording' : 'Toggle floating camera bubble'}
              onClick={async () => {
                if (!api) return;
                setBubble(await api.setCameraBubbleVisible(!bubble.visible));
              }}
              style={{
                padding: '6px 12px',
                borderRadius: 6,
                border: '1px solid var(--border-strong)',
                background: bubble.visible ? 'var(--ink)' : 'var(--bg-surface)',
                color: bubble.visible ? 'var(--bg-surface)' : 'var(--ink)',
                fontWeight: 500,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              {bubble.visible ? 'Camera On' : 'Camera Off'}
            </button>
            {[
              { label: 'S', size: 0.16 },
              { label: 'M', size: 0.22 },
              { label: 'L', size: 0.28 },
            ].map((opt) => {
              const active = Math.abs(bubble.normSize - opt.size) < 0.02;
              return (
                <button
                  key={opt.label}
                  type="button"
                  onClick={async () => {
                    if (!api) return;
                    setBubble(await api.updateCameraBubble({ normSize: opt.size }));
                  }}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--border-strong)',
                    background: active ? 'var(--ink)' : 'var(--bg-surface)',
                    color: active ? 'var(--bg-surface)' : 'var(--ink)',
                    fontWeight: active ? 600 : 400,
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
            <label style={{ fontSize: 13, marginLeft: 4 }}>
              <input
                type="checkbox"
                checked={bubble.mirrored}
                onChange={async (e) => {
                  if (!api) return;
                  setBubble(await api.updateCameraBubble({ mirrored: e.target.checked }));
                }}
              />{' '}
              Mirror
            </label>
          </div>
          <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginBottom: 0 }}>
            Drag or resize the floating bubble anywhere on screen — even mid-recording.
          </p>
        </section>

        <section className="yarn-panel">
          <h3 style={{ marginTop: 0, marginBottom: 10, fontSize: 15 }}>Audio &amp; Countdown</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <label style={{ whiteSpace: 'nowrap' }}>
                <input
                  type="checkbox"
                  disabled={isBusy}
                  checked={includeMic}
                  onChange={(e) => setIncludeMic(e.target.checked)}
                />{' '}
                Mic
              </label>
              <select
                disabled={isBusy || !includeMic}
                value={selectedMicId}
                onChange={(e) => setSelectedMicId(e.target.value)}
                style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
              >
                {mics.length === 0 ? (
                  <option value="">Default Microphone</option>
                ) : (
                  mics.map((m, idx) => (
                    <option key={m.deviceId || idx} value={m.deviceId}>
                      {m.label || `Microphone ${idx + 1}`}
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                disabled={!includeMic}
                onClick={toggleMute}
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: `1px solid ${muted ? 'var(--danger-border)' : 'var(--border-strong)'}`,
                  background: muted ? 'var(--danger-soft)' : 'var(--bg-surface)',
                  color: muted ? 'var(--danger)' : 'var(--ink)',
                  fontWeight: muted ? 600 : 400,
                  cursor: 'pointer',
                }}
              >
                {muted ? 'Unmute' : 'Mute'}
              </button>
            </div>

            <div style={{ height: 6, background: 'var(--bg-chrome)', borderRadius: 999, overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.round(micLevel * 100)}%`,
                  height: '100%',
                  background: micLevel > 0.85 ? 'var(--danger)' : 'var(--success)',
                  transition: 'width 80ms linear',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ opacity: isWindows ? 1 : 0.7 }}>
                <input
                  type="checkbox"
                  disabled={isBusy || !isWindows}
                  checked={isWindows && includeSystemAudio}
                  onChange={(e) => setIncludeSystemAudio(e.target.checked)}
                />{' '}
                System audio {isWindows ? '(WASAPI loopback)' : '(Windows only)'}
              </label>

              <label>
                Countdown:{' '}
                <select
                  disabled={isBusy}
                  value={countdownSec}
                  onChange={(e) => setCountdownSec(Number(e.target.value) as CountdownSeconds)}
                  style={{ padding: '3px 6px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                >
                  <option value={0}>Off</option>
                  <option value={3}>3s</option>
                  <option value={5}>5s</option>
                </select>
              </label>
            </div>
          </div>
        </section>
      </div>

      <section
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          padding: 16,
          borderRadius: 12,
          background: 'var(--bg-subtle)',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          {phase === 'idle' && (
            <button
              type="button"
              disabled={starting || visibleSources.length === 0}
              onClick={() => void startWithCountdown()}
              style={{
                padding: '10px 20px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--danger-solid)',
                color: '#FFFFFF',
                fontWeight: 600,
                fontSize: 15,
                cursor: 'pointer',
              }}
            >
              {starting ? 'Starting…' : 'Start Recording'}
            </button>
          )}

          {phase === 'countdown' && (
            <>
              <strong style={{ fontSize: 18, color: 'var(--accent)', fontVariantNumeric: 'tabular-nums' }}>
                Starting in {countdownRemaining}…
              </strong>
              <button type="button" onClick={() => void cancelRecording()} style={secondaryBtnStyle}>
                Cancel
              </button>
            </>
          )}

          {(phase === 'recording' || phase === 'paused') && (
            <>
              <strong style={{ fontSize: 18, fontVariantNumeric: 'tabular-nums' }}>
                {formatTimer(elapsedMs)}
              </strong>
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                Segment {segmentIndex + 1}
              </span>
              {phase === 'recording' ? (
                <button type="button" onClick={() => void pauseRecording()} style={secondaryBtnStyle}>
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  onClick={resumeRecording}
                  style={{
                    padding: '7px 14px',
                    borderRadius: 8,
                    border: 'none',
                    background: 'var(--accent-solid)',
                    color: '#1C1C1E',
                    fontWeight: 600,
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  Resume
                </button>
              )}
              <button type="button" onClick={() => void restartRecording()} style={secondaryBtnStyle}>
                Restart
              </button>
              <button
                type="button"
                onClick={() => void stopAndSaveRecording()}
                style={{
                  padding: '8px 16px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--ink)',
                  color: 'var(--bg-surface)',
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                Stop &amp; Save
              </button>
              {confirmDiscard ? (
                <button
                  type="button"
                  onClick={() => void cancelRecording()}
                  style={{
                    padding: '7px 12px',
                    borderRadius: 8,
                    border: 'none',
                    background: 'var(--danger-solid)',
                    color: '#FFFFFF',
                    fontWeight: 600,
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  Confirm Discard
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDiscard(true);
                    if (discardConfirmTimerRef.current !== null) {
                      window.clearTimeout(discardConfirmTimerRef.current);
                    }
                    discardConfirmTimerRef.current = window.setTimeout(() => {
                      setConfirmDiscard(false);
                    }, 4000);
                  }}
                  style={{
                    padding: '7px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--danger-border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--danger)',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  Discard
                </button>
              )}
            </>
          )}

          {phase === 'finalizing' && <strong>Finalizing master MP4 &amp; thumbnail…</strong>}
        </div>

        <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>{statusMessage}</span>
      </section>
    </div>
  );
}
