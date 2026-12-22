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
}

function formatTimer(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function RecorderView({ onRecordingSaved }: RecorderViewProps) {
  const api = window.yarn;
  const [captureMode, setCaptureMode] = useState<CaptureMode>('screen');
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [region, setRegion] = useState<CaptureRegion | null>(null);

  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState('');
  const [includeMic, setIncludeMic] = useState(true);
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [includeSystemAudio, setIncludeSystemAudio] = useState(true);
  const [countdownSec, setCountdownSec] = useState<CountdownSeconds>(3);

  const [bubble, setBubble] = useState<CameraBubbleState>({
    visible: false,
    normX: 0.88,
    normY: 0.82,
    normSize: 0.22,
    mirrored: true,
  });

  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [countdownRemaining, setCountdownRemaining] = useState(0);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [statusMessage, setStatusMessage] = useState('Nothing uploads until you choose to share.');

  const recorderRef = useRef<MediaRecorder | null>(null);
  const compositorRef = useRef<CompositorHandle | null>(null);
  const streamsRef = useRef<MediaStream[]>([]);
  const sessionIdRef = useRef('');
  const segmentIndexRef = useRef(0);
  const pendingWritesRef = useRef<Promise<unknown>[]>([]);
  const elapsedAccumRef = useRef(0);
  const segmentStartedAtRef = useRef(0);
  const phaseRef = useRef<RecorderPhase>('idle');
  const mutedRef = useRef(false);
  const countdownTimerRef = useRef<number | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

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
      const list = await api.listCaptureSources();
      setSources(list);
      if (list[0]) {
        setSelectedSourceId((prev) => prev || list[0]!.id);
      }
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter((d) => d.kind === 'audioinput');
      setMics(audioInputs);
      if (audioInputs[0]) {
        setSelectedMicId((prev) => prev || audioInputs[0]!.deviceId);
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
      s.getTracks().forEach((t) => t.stop());
    }
    streamsRef.current = [];
  }, []);

  const startMediaRecorderSegment = useCallback(
    (stream: MediaStream, segIdx: number) => {
      if (!api) return;
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      const rec = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: 4_500_000,
      });
      const activeSessionId = sessionIdRef.current;

      rec.ondataavailable = (evt) => {
        if (evt.data.size > 0) {
          const p = evt.data.arrayBuffer().then((buf) =>
            api.appendSegmentChunk(activeSessionId, segIdx, new Uint8Array(buf))
          );
          pendingWritesRef.current.push(p);
        }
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
    if (!rec) return;
    if (rec.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        rec.onstop = () => resolve();
        rec.stop();
      });
    }
    await Promise.all(pendingWritesRef.current);
    pendingWritesRef.current = [];
  }, []);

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
      setStatusMessage('Select a display or window to record.');
      return;
    }

    try {
      setStatusMessage('Initializing capture streams…');
      await api.selectCaptureSource(sourceId, includeSystemAudio);

      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: includeSystemAudio,
      });
      streamsRef.current = [screenStream];

      let cameraStream: MediaStream | null = null;
      if (bubble.visible) {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { width: 480, height: 480 },
          audio: false,
        });
        streamsRef.current.push(cameraStream);
      }

      let micStream: MediaStream | null = null;
      if (includeMic) {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: selectedMicId ? { deviceId: { exact: selectedMicId } } : true,
          video: false,
        });
        streamsRef.current.push(micStream);
      }

      const compositor = await createScreenAndBubbleCompositor({
        screenStream,
        cameraStream,
        micStream,
        initialBubble: bubble,
        region: captureMode === 'region' ? region : null,
        initialMuted: mutedRef.current,
        fps: 30,
      });
      compositorRef.current = compositor;

      const sessionId = `rec-${Date.now()}`;
      sessionIdRef.current = sessionId;
      segmentIndexRef.current = 0;
      setSegmentIndex(0);
      elapsedAccumRef.current = 0;
      setElapsedMs(0);
      pendingWritesRef.current = [];

      startMediaRecorderSegment(compositor.stream, 0);
      setPhase('recording');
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
      cleanupStreams();
      setPhase('idle');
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
    region,
    selectedMicId,
    selectedSourceId,
    sources,
    startMediaRecorderSegment,
    syncHud,
  ]);

  const startWithCountdown = useCallback(async () => {
    if (!api || phaseRef.current !== 'idle') return;
    if (countdownSec === 0) {
      await beginCaptureNow();
      return;
    }

    setPhase('countdown');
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
  }, [api, beginCaptureNow, countdownSec, syncHud]);

  const pauseRecording = useCallback(async () => {
    if (phaseRef.current !== 'recording') return;
    elapsedAccumRef.current += Date.now() - segmentStartedAtRef.current;
    setElapsedMs(elapsedAccumRef.current);
    await stopActiveSegment();
    setPhase('paused');
    syncHud({
      phase: 'paused',
      elapsedMs: elapsedAccumRef.current,
      countdownRemaining: 0,
      segmentCount: segmentIndexRef.current + 1,
      muted: mutedRef.current,
    });
    setStatusMessage(`Paused after segment ${segmentIndexRef.current + 1}. Ready to resume.`);
  }, [stopActiveSegment, syncHud]);

  const resumeRecording = useCallback(() => {
    if (phaseRef.current !== 'paused' || !compositorRef.current) return;
    const nextSeg = segmentIndexRef.current + 1;
    segmentIndexRef.current = nextSeg;
    setSegmentIndex(nextSeg);
    startMediaRecorderSegment(compositorRef.current.stream, nextSeg);
    setPhase('recording');
    syncHud({
      phase: 'recording',
      elapsedMs: elapsedAccumRef.current,
      countdownRemaining: 0,
      segmentCount: nextSeg + 1,
      muted: mutedRef.current,
    });
    setStatusMessage(`Recording resumed (segment ${nextSeg + 1})…`);
  }, [startMediaRecorderSegment, syncHud]);

  const cancelRecording = useCallback(async () => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    await stopActiveSegment();
    cleanupStreams();
    if (api && sessionIdRef.current) {
      await api.discardRecordingSession(sessionIdRef.current);
      sessionIdRef.current = '';
    }
    await api?.setHudVisible(false);
    setPhase('idle');
    setElapsedMs(0);
    setStatusMessage('Recording canceled and discarded.');
  }, [api, cleanupStreams, stopActiveSegment]);

  const restartRecording = useCallback(async () => {
    await cancelRecording();
    await startWithCountdown();
  }, [cancelRecording, startWithCountdown]);

  const stopAndSaveRecording = useCallback(async () => {
    if (!api || (phaseRef.current !== 'recording' && phaseRef.current !== 'paused')) return;
    if (phaseRef.current === 'recording') {
      elapsedAccumRef.current += Date.now() - segmentStartedAtRef.current;
    }
    const finalDurationMs = Math.max(500, elapsedAccumRef.current);
    const width = compositorRef.current?.width ?? 1280;
    const height = compositorRef.current?.height ?? 720;
    const fps = compositorRef.current?.fps ?? 30;
    const sid = sessionIdRef.current;

    setPhase('finalizing');
    setStatusMessage('Saving local recording & generating thumbnail…');
    await stopActiveSegment();
    cleanupStreams();
    await api.setHudVisible(false);

    try {
      const saved = await api.finalizeRecording({
        sessionId: sid,
        durationMs: finalDurationMs,
        width,
        height,
        fps,
      });
      sessionIdRef.current = '';
      setPhase('idle');
      setElapsedMs(0);
      setStatusMessage(`Saved "${saved.title}" to your local library.`);
      onRecordingSaved(saved);
    } catch (err) {
      setPhase('idle');
      setStatusMessage(`Failed to finalize recording: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [api, cleanupStreams, onRecordingSaved, stopActiveSegment]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      compositorRef.current?.setMicMuted(next);
      return next;
    });
  }, []);

  // Listen to interactive buttons from the isolated floating HUD window
  useEffect(() => {
    if (!api) return;
    const unsub = api.onHudAction((action: HudAction) => {
      if (action === 'pause') void pauseRecording();
      else if (action === 'resume') resumeRecording();
      else if (action === 'stop') void stopAndSaveRecording();
      else if (action === 'restart') void restartRecording();
      else if (action === 'cancel') void cancelRecording();
      else if (action === 'toggle-mute') toggleMute();
    });
    return () => unsub();
  }, [
    api,
    cancelRecording,
    pauseRecording,
    restartRecording,
    resumeRecording,
    stopAndSaveRecording,
    toggleMute,
  ]);

  const visibleSources =
    captureMode === 'window'
      ? sources.filter((s) => s.kind === 'window')
      : sources.filter((s) => s.kind === 'screen');

  const isBusy = phase !== 'idle';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <PermissionsBanner />
      <section style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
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
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', cursor: 'pointer' }}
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
              padding: '10px 12px',
              background: '#f0f9ff',
              border: '1px solid #bae6fd',
              borderRadius: 8,
              marginBottom: 12,
              fontSize: 13,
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
                background: '#0284c7',
                color: '#fff',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {region ? 'Change Region' : 'Select Region…'}
            </button>
          </div>
        )}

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
                cursor: isBusy ? 'not-allowed' : 'pointer',
              }}
            >
              <img src={src.thumbnailDataUrl} alt={src.name} style={{ width: '100%', borderRadius: 4 }} />
              <div style={{ fontSize: 12, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {src.name}
              </div>
            </button>
          ))}
        </div>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
        <section style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
          <h3 style={{ marginTop: 0, fontSize: 15 }}>Camera Bubble</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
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
                cursor: 'pointer',
              }}
            >
              {bubble.visible ? 'Camera On' : 'Camera Off'}
            </button>
            {[
              { label: 'S', size: 0.16 },
              { label: 'M', size: 0.22 },
              { label: 'L', size: 0.28 },
            ].map((opt) => (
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
                  background: Math.abs(bubble.normSize - opt.size) < 0.02 ? 'var(--ink)' : 'var(--bg-surface)',
                  color: Math.abs(bubble.normSize - opt.size) < 0.02 ? '#fff' : '#111827',
                  cursor: 'pointer',
                }}
              >
                {opt.label}
              </button>
            ))}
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
            Drag the floating bubble anywhere on screen — even mid-recording.
          </p>
        </section>

        <section style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
          <h3 style={{ marginTop: 0, fontSize: 15 }}>Audio &amp; Countdown</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <label>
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
                style={{ flex: 1, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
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
                  border: '1px solid var(--border-strong)',
                  background: muted ? '#fee2e2' : '#fff',
                  color: muted ? '#991b1b' : '#111827',
                  cursor: 'pointer',
                }}
              >
                {muted ? 'Unmute' : 'Mute'}
              </button>
            </div>

            <div style={{ height: 6, background: '#e5e7eb', borderRadius: 999, overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.round(micLevel * 100)}%`,
                  height: '100%',
                  background: micLevel > 0.85 ? '#ef4444' : '#22c55e',
                  transition: 'width 80ms linear',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label>
                <input
                  type="checkbox"
                  disabled={isBusy}
                  checked={includeSystemAudio}
                  onChange={(e) => setIncludeSystemAudio(e.target.checked)}
                />{' '}
                System audio (loopback)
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
          padding: 16,
          borderRadius: 12,
          background: 'var(--bg-subtle)',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          {phase === 'idle' && (
            <button
              type="button"
              disabled={!selectedSourceId && sources.length === 0}
              onClick={() => void startWithCountdown()}
              style={{
                padding: '10px 20px',
                borderRadius: 8,
                border: 'none',
                background: '#dc2626',
                color: '#fff',
                fontWeight: 600,
                fontSize: 15,
                cursor: 'pointer',
              }}
            >
              Start Recording
            </button>
          )}

          {phase === 'countdown' && (
            <>
              <strong style={{ fontSize: 18, color: '#0284c7' }}>
                Starting in {countdownRemaining}…
              </strong>
              <button type="button" onClick={() => void cancelRecording()}>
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
                <button type="button" onClick={() => void pauseRecording()}>
                  Pause
                </button>
              ) : (
                <button type="button" onClick={resumeRecording}>
                  Resume
                </button>
              )}
              <button type="button" onClick={() => void restartRecording()}>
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
                  cursor: 'pointer',
                }}
              >
                Stop &amp; Save
              </button>
              <button type="button" onClick={() => void cancelRecording()}>
                Discard
              </button>
            </>
          )}

          {phase === 'finalizing' && <strong>Finalizing master MP4 &amp; thumbnail…</strong>}
        </div>

        <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>{statusMessage}</span>
      </section>
    </div>
  );
}
