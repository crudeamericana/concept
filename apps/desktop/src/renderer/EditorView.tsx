import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  PLAYBACK_SPEEDS,
  computeEditedDurationMs,
  detectFillerAndPauseIntervals,
  findNextKeptTimeMs,
  removeSegmentAt,
  splitSegmentAt,
  subtractExcludedIntervals,
  trimEdlBounds,
  type LocalRecording,
  type PlaybackSpeed,
  type ProjectEdl,
  type SpikeExportResult,
  type Transcript,
} from '@yarn/shared';

interface EditorViewProps {
  recording: LocalRecording;
  onBack: () => void;
  onOpenAiModels: () => void;
  onSaved: () => Promise<void>;
  onShareAfterSave: (recordingId: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

interface EdlHistoryState {
  edl: ProjectEdl;
  past: ProjectEdl[];
  future: ProjectEdl[];
  dirty: boolean;
}

type EdlHistoryAction =
  | { type: 'LOAD'; edl: ProjectEdl }
  | { type: 'COMMIT'; edl: ProjectEdl }
  | { type: 'BEGIN_DRAG' }
  | { type: 'PREVIEW_DRAG'; edl: ProjectEdl }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'MARK_SAVED' };

function makeDefaultEdl(durationMs: number): ProjectEdl {
  return {
    version: 1,
    speed: 1,
    audioCleanup: false,
    keepSegments: [{ startMs: 0, endMs: Math.max(100, durationMs) }],
  };
}

function edlEquals(a: ProjectEdl, b: ProjectEdl): boolean {
  if (a.speed !== b.speed || a.audioCleanup !== b.audioCleanup) return false;
  if (a.keepSegments.length !== b.keepSegments.length) return false;
  for (let i = 0; i < a.keepSegments.length; i++) {
    if (
      a.keepSegments[i]!.startMs !== b.keepSegments[i]!.startMs ||
      a.keepSegments[i]!.endMs !== b.keepSegments[i]!.endMs
    ) {
      return false;
    }
  }
  return true;
}

function edlHistoryReducer(state: EdlHistoryState, action: EdlHistoryAction): EdlHistoryState {
  switch (action.type) {
    case 'LOAD':
      return { edl: action.edl, past: [], future: [], dirty: false };
    case 'COMMIT':
      if (edlEquals(state.edl, action.edl)) return state;
      return {
        edl: action.edl,
        past: [...state.past.slice(-39), state.edl],
        future: [],
        dirty: true,
      };
    case 'BEGIN_DRAG':
      return {
        ...state,
        past: [...state.past.slice(-39), state.edl],
        future: [],
      };
    case 'PREVIEW_DRAG':
      if (edlEquals(state.edl, action.edl)) return state;
      return {
        ...state,
        edl: action.edl,
        dirty: true,
      };
    case 'UNDO': {
      const prev = state.past[state.past.length - 1];
      if (!prev) return state;
      return {
        edl: prev,
        past: state.past.slice(0, -1),
        future: [state.edl, ...state.future],
        dirty: true,
      };
    }
    case 'REDO': {
      const next = state.future[0];
      if (!next) return state;
      return {
        edl: next,
        past: [...state.past, state.edl],
        future: state.future.slice(1),
        dirty: true,
      };
    }
    case 'MARK_SAVED':
      return { ...state, dirty: false };
  }
}

function formatMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const tenths = Math.floor((safe % 1000) / 100);
  return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function EditorView({
  recording,
  onBack,
  onOpenAiModels,
  onSaved,
  onShareAfterSave,
  onDirtyChange,
}: EditorViewProps) {
  const api = window.yarn;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const draggingTrimRef = useRef(false);

  const [durationMs, setDurationMs] = useState<number>(Math.max(100, recording.durationMs));
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [waveform, setWaveform] = useState<number[]>([]);
  const [selectedSegIndex, setSelectedSegIndex] = useState<number>(0);

  const [history, dispatch] = useReducer(edlHistoryReducer, undefined, () => ({
    edl: makeDefaultEdl(recording.durationMs),
    past: [],
    future: [],
    dirty: false,
  }));
  const { edl, past, future, dirty } = history;

  // Phase 4: On-Device AI state
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [titling, setTitling] = useState(false);
  const [selectedWordIds, setSelectedWordIds] = useState<Set<string>>(new Set());
  const [lastClickedWordIdx, setLastClickedWordIdx] = useState<number | null>(null);

  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>(
    'Non-destructive edits are stored in project.json. Your original master recording is never overwritten.'
  );
  const [lastExport, setLastExport] = useState<SpikeExportResult | null>(null);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    setDurationMs(Math.max(100, recording.durationMs));
    setCurrentMs(0);
    setSelectedSegIndex(0);
    setSelectedWordIds(new Set());
    setLastClickedWordIdx(null);
    setLastExport(null);

    void api.getProjectEdl(recording.id).then((loaded) => {
      if (cancelled) return;
      dispatch({ type: 'LOAD', edl: loaded });
    });

    void api.getWaveformPeaks(recording.id, 120).then((peaks) => {
      if (!cancelled) setWaveform(peaks);
    });

    void api.getTranscript(recording.id).then((tr) => {
      if (!cancelled) setTranscript(tr);
    });

    return () => {
      cancelled = true;
    };
  }, [api, recording.id, recording.durationMs]);

  // Keep live video playback rate synced to EDL speed
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = edl.speed;
    }
  }, [edl.speed]);

  const commitEdlChange = useCallback((next: ProjectEdl) => {
    dispatch({ type: 'COMMIT', edl: next });
  }, []);

  const undo = useCallback(() => {
    dispatch({ type: 'UNDO' });
  }, []);

  const redo = useCallback(() => {
    dispatch({ type: 'REDO' });
  }, []);

  const enforceKeepSegments = useCallback(
    (el: HTMLVideoElement) => {
      const ms = Math.round(el.currentTime * 1000);
      setCurrentMs(ms);
      if (el.paused) return;

      const nextJump = findNextKeptTimeMs(edl.keepSegments, ms);
      if (nextJump === 'end') {
        el.pause();
        const firstStart = edl.keepSegments[0]?.startMs ?? 0;
        el.currentTime = firstStart / 1000;
        setCurrentMs(firstStart);
      } else if (nextJump !== null) {
        el.currentTime = nextJump / 1000;
        setCurrentMs(nextJump);
      }
    },
    [edl.keepSegments]
  );

  // Smooth 60fps requestAnimationFrame cut-skipping loop while playing (4x tighter than timeupdate)
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const tick = () => {
      const el = videoRef.current;
      if (el && !el.paused) {
        enforceKeepSegments(el);
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [playing, enforceKeepSegments]);

  // Keyboard shortcuts: Undo / Redo / Space play-pause
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (
        e.key === ' ' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        target?.tagName !== 'BUTTON' &&
        target?.tagName !== 'VIDEO'
      ) {
        e.preventDefault();
        const el = videoRef.current;
        if (!el) return;
        if (el.paused) void el.play();
        else el.pause();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redo, undo]);

  const outerStartMs = edl.keepSegments[0]?.startMs ?? 0;
  const outerEndMs = edl.keepSegments[edl.keepSegments.length - 1]?.endMs ?? durationMs;
  const editedDurationMs = useMemo(() => computeEditedDurationMs(edl), [edl]);

  const detectedCleanup = useMemo(
    () => (transcript ? detectFillerAndPauseIntervals(transcript.words) : null),
    [transcript]
  );

  // Only count filler/pause intervals that overlap currently kept segments
  const activeFillerIntervals = useMemo(() => {
    if (!detectedCleanup) return [];
    return detectedCleanup.fillerIntervals.filter((interval) =>
      edl.keepSegments.some((seg) => seg.startMs < interval.endMs && seg.endMs > interval.startMs)
    );
  }, [detectedCleanup, edl.keepSegments]);

  const activePauseIntervals = useMemo(() => {
    if (!detectedCleanup) return [];
    return detectedCleanup.pauseIntervals.filter((interval) =>
      edl.keepSegments.some((seg) => seg.startMs < interval.endMs && seg.endMs > interval.startMs)
    );
  }, [detectedCleanup, edl.keepSegments]);

  function seekTo(ms: number) {
    const clamped = Math.max(0, Math.min(durationMs, ms));
    setCurrentMs(clamped);
    if (videoRef.current) {
      videoRef.current.currentTime = clamped / 1000;
    }
  }

  function handleTimelineClick(e: React.MouseEvent<HTMLDivElement>) {
    const box = timelineRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    seekTo(Math.round(ratio * durationMs));
  }

  async function handleSave(): Promise<boolean> {
    if (!api) return false;
    setSaving(true);
    try {
      await api.saveProjectEdl(recording.id, edl);
      dispatch({ type: 'MARK_SAVED' });
      setStatusMessage('Saved edits to project.json.');
      await onSaved();
      return true;
    } catch (err) {
      setStatusMessage(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleExportLocal() {
    if (!api) return;
    const ok = dirty ? await handleSave() : true;
    if (!ok) return;

    setExporting(true);
    setLastExport(null);
    setStatusMessage('Rendering full-quality faststart MP4 locally…');
    try {
      // Use 'byo' tier for local disk exports so 1440p/4K recordings preserve full native quality
      const result = await api.exportEditedRecording(recording.id, 'byo');
      setLastExport(result);
      setStatusMessage(
        `Exported edited MP4 (${result.encoderUsed}, faststart=${result.faststartVerified ? 'verified' : 'no'}, ${formatMs(result.durationMs)})`
      );
    } catch (err) {
      setStatusMessage(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }

  async function handleSaveAndShare() {
    if (sharing) return;
    setSharing(true);
    try {
      const ok = dirty ? await handleSave() : true;
      if (!ok) return;
      await onShareAfterSave(recording.id);
    } finally {
      setSharing(false);
    }
  }

  async function handleGenerateTranscript() {
    if (!api) return;
    setTranscribing(true);
    setStatusMessage('Running local whisper.cpp transcription on-device…');
    try {
      const generated = await api.transcribeRecording(recording.id);
      setTranscript(generated);
      setSelectedWordIds(new Set());
      await onSaved();
      setStatusMessage(
        `Transcribed ${generated.words.length} words locally using ${generated.modelId}.`
      );
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTranscribing(false);
    }
  }

  async function handleAutoTitle() {
    if (!api) return;
    setTitling(true);
    try {
      const res = await api.suggestAutoTitle(recording.id);
      await api.renameRecording(recording.id, res.title);
      await onSaved();
      setStatusMessage(`Auto-titled "${res.title}" locally (${res.source}).`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setTitling(false);
    }
  }

  function cutWordIntervals(intervals: { startMs: number; endMs: number }[], label: string) {
    if (intervals.length === 0) return;
    const padded = intervals.map((r) => ({
      startMs: Math.max(0, r.startMs - 30),
      endMs: Math.min(durationMs, r.endMs + 30),
    }));
    const nextSegs = subtractExcludedIntervals(edl.keepSegments, padded, 80);
    if (nextSegs.length === 0) {
      setStatusMessage('Cannot cut entire video — at least one clip must remain.');
      return;
    }
    commitEdlChange({ ...edl, keepSegments: nextSegs });
    setSelectedWordIds(new Set());
    setStatusMessage(`Cut ${label} from timeline (Undo available).`);
  }

  const isBucketKept = (bucketIndex: number, total: number): boolean => {
    const midMs = ((bucketIndex + 0.5) / total) * durationMs;
    return edl.keepSegments.some((s) => midMs >= s.startMs && midMs <= s.endMs);
  };

  const isWordKept = (startMs: number, endMs: number): boolean => {
    const mid = (startMs + endMs) / 2;
    return edl.keepSegments.some((s) => mid >= s.startMs && mid <= s.endMs);
  };

  const isFillerWord = (startMs: number, endMs: number): boolean => {
    if (!detectedCleanup) return false;
    const mid = (startMs + endMs) / 2;
    return detectedCleanup.fillerIntervals.some((r) => mid >= r.startMs && mid <= r.endMs);
  };

  const safeSelectedSegIndex = Math.min(selectedSegIndex, Math.max(0, edl.keepSegments.length - 1));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            type="button"
            onClick={onBack}
            style={{
              padding: '6px 12px',
              borderRadius: 8,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              cursor: 'pointer',
              fontSize: 13,
            }}
          >
            ← Library
          </button>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>{recording.title}</h2>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Original: {formatMs(durationMs)} → Edited: <strong>{formatMs(editedDurationMs)}</strong>{' '}
              ({edl.keepSegments.length} segment{edl.keepSegments.length === 1 ? '' : 's'} · {edl.speed}x
              {edl.audioCleanup ? ' · Audio Cleanup On' : ''})
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={past.length === 0}
            onClick={undo}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 12, cursor: 'pointer' }}
          >
            Undo
          </button>
          <button
            type="button"
            disabled={future.length === 0}
            onClick={redo}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 12, cursor: 'pointer' }}
          >
            Redo
          </button>
          <button
            type="button"
            onClick={() => commitEdlChange(makeDefaultEdl(durationMs))}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 12, cursor: 'pointer' }}
          >
            Reset
          </button>
          <button
            type="button"
            disabled={saving || !dirty}
            onClick={() => void handleSave()}
            style={{
              padding: '6px 12px',
              borderRadius: 6,
              border: `1px solid ${dirty ? 'transparent' : 'var(--border)'}`,
              background: dirty ? 'var(--ink)' : 'var(--bg-chrome)',
              color: dirty ? 'var(--bg-surface)' : 'var(--ink-muted)',
              fontWeight: 600,
              fontSize: 12,
              cursor: dirty ? 'pointer' : 'default',
            }}
          >
            {saving ? 'Saving…' : dirty ? 'Save Edits' : 'Saved'}
          </button>
        </div>
      </div>

      {/* Real-time Cut-Skipping Preview Player */}
      {api && (
        <video
          ref={videoRef}
          src={api.toMediaUrl(recording.mediaPath)}
          poster={recording.thumbnailPath ? api.toMediaUrl(recording.thumbnailPath) : undefined}
          controls
          playsInline
          onPlay={(e) => {
            e.currentTarget.playbackRate = edl.speed;
            setPlaying(true);
            enforceKeepSegments(e.currentTarget);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => enforceKeepSegments(e.currentTarget)}
          onLoadedMetadata={(e) => {
            e.currentTarget.playbackRate = edl.speed;
            if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
              const ms = Math.round(e.currentTarget.duration * 1000);
              setDurationMs(ms);
            }
          }}
          style={{ width: '100%', maxHeight: 380, borderRadius: 12, background: '#000' }}
        />
      )}

      {/* Waveform Timeline */}
      <section style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 14, background: 'var(--bg-subtle)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, fontSize: 13, gap: 8, flexWrap: 'wrap' }}>
          <strong style={{ fontVariantNumeric: 'tabular-nums' }}>Playhead: {formatMs(currentMs)}</strong>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() =>
                commitEdlChange({
                  ...edl,
                  keepSegments: trimEdlBounds(edl.keepSegments, currentMs, outerEndMs),
                })
              }
              style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', cursor: 'pointer', fontSize: 12 }}
            >
              Trim Start Here
            </button>
            <button
              type="button"
              onClick={() =>
                commitEdlChange({
                  ...edl,
                  keepSegments: trimEdlBounds(edl.keepSegments, outerStartMs, currentMs),
                })
              }
              style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', cursor: 'pointer', fontSize: 12 }}
            >
              Trim End Here
            </button>
            <button
              type="button"
              onClick={() => {
                const nextSegs = splitSegmentAt(edl.keepSegments, currentMs);
                if (nextSegs.length !== edl.keepSegments.length) {
                  commitEdlChange({ ...edl, keepSegments: nextSegs });
                }
              }}
              style={{ padding: '5px 10px', borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, cursor: 'pointer', fontSize: 12 }}
            >
              Split at Playhead
            </button>
            <button
              type="button"
              disabled={edl.keepSegments.length <= 1}
              onClick={() => {
                const nextSegs = removeSegmentAt(edl.keepSegments, safeSelectedSegIndex);
                setSelectedSegIndex(Math.max(0, safeSelectedSegIndex - 1));
                commitEdlChange({ ...edl, keepSegments: nextSegs });
              }}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                border: '1px solid var(--danger-border)',
                background: 'var(--bg-surface)',
                color: 'var(--danger)',
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              Cut Selected Segment
            </button>
          </div>
        </div>

        {/* Clickable Waveform Bar */}
        <div
          ref={timelineRef}
          onClick={handleTimelineClick}
          style={{
            position: 'relative',
            height: 72,
            background: 'var(--bg-chrome)',
            borderRadius: 8,
            border: '1px solid var(--border-strong)',
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            padding: '6px 4px',
            cursor: 'pointer',
            overflow: 'hidden',
          }}
        >
          {(waveform.length > 0 ? waveform : new Array<number>(100).fill(0.25)).map((peak, idx, arr) => {
            const kept = isBucketKept(idx, arr.length);
            const hPct = Math.max(12, Math.round(peak * 95));
            return (
              <div
                key={idx}
                style={{
                  flex: 1,
                  height: `${hPct}%`,
                  borderRadius: 2,
                  background: kept ? 'var(--accent-solid)' : 'var(--border-strong)',
                  opacity: kept ? 0.9 : 0.45,
                }}
              />
            );
          })}

          <div
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: `${Math.min(100, Math.max(0, (currentMs / durationMs) * 100))}%`,
              width: 2,
              background: 'var(--danger)',
              pointerEvents: 'none',
            }}
          />
        </div>

        {/* Trim Sliders (single undo snapshot per drag gesture) */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginTop: 12, fontSize: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>Trim Start: {formatMs(outerStartMs)}</span>
            <input
              type="range"
              min={0}
              max={Math.max(0, outerEndMs - 200)}
              step={50}
              value={outerStartMs}
              onPointerDown={() => {
                if (!draggingTrimRef.current) {
                  draggingTrimRef.current = true;
                  dispatch({ type: 'BEGIN_DRAG' });
                }
              }}
              onPointerUp={() => {
                draggingTrimRef.current = false;
              }}
              onBlur={() => {
                draggingTrimRef.current = false;
              }}
              onChange={(e) => {
                const nextStart = Number(e.target.value);
                const nextEdl: ProjectEdl = {
                  ...edl,
                  keepSegments: trimEdlBounds(edl.keepSegments, nextStart, outerEndMs),
                };
                if (draggingTrimRef.current) {
                  dispatch({ type: 'PREVIEW_DRAG', edl: nextEdl });
                } else {
                  commitEdlChange(nextEdl);
                }
                seekTo(nextStart);
              }}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>Trim End: {formatMs(outerEndMs)}</span>
            <input
              type="range"
              min={Math.min(durationMs, outerStartMs + 200)}
              max={durationMs}
              step={50}
              value={outerEndMs}
              onPointerDown={() => {
                if (!draggingTrimRef.current) {
                  draggingTrimRef.current = true;
                  dispatch({ type: 'BEGIN_DRAG' });
                }
              }}
              onPointerUp={() => {
                draggingTrimRef.current = false;
              }}
              onBlur={() => {
                draggingTrimRef.current = false;
              }}
              onChange={(e) => {
                const nextEnd = Number(e.target.value);
                const nextEdl: ProjectEdl = {
                  ...edl,
                  keepSegments: trimEdlBounds(edl.keepSegments, outerStartMs, nextEnd),
                };
                if (draggingTrimRef.current) {
                  dispatch({ type: 'PREVIEW_DRAG', edl: nextEdl });
                } else {
                  commitEdlChange(nextEdl);
                }
                seekTo(Math.max(outerStartMs, nextEnd - 500));
              }}
            />
          </label>
        </div>

        {/* Kept Segments List */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 12 }}>
          {edl.keepSegments.map((seg, idx) => (
            <button
              key={`${seg.startMs}-${seg.endMs}-${idx}`}
              type="button"
              onClick={() => {
                setSelectedSegIndex(idx);
                seekTo(seg.startMs);
              }}
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                border: safeSelectedSegIndex === idx ? '2px solid var(--accent-solid)' : '1px solid var(--border-strong)',
                background: safeSelectedSegIndex === idx ? 'var(--accent-soft)' : 'var(--bg-surface)',
                color: 'var(--ink)',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Clip {idx + 1}: {formatMs(seg.startMs)}–{formatMs(seg.endMs)}
            </button>
          ))}
        </div>
      </section>

      {/* Phase 4: On-Device AI Tools & Edit-by-Transcript */}
      <section className="yarn-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 14 }}>On-Device AI &amp; Edit-by-Transcript</strong>
            <label style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={edl.audioCleanup}
                onChange={(e) => commitEdlChange({ ...edl, audioCleanup: e.target.checked })}
              />
              Audio Cleanup (RNNoise + Loudness)
            </label>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={transcribing}
              onClick={() => void handleGenerateTranscript()}
              style={{
                padding: '5px 12px',
                borderRadius: 6,
                border: 'none',
                background: 'var(--ink)',
                color: 'var(--bg-surface)',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {transcribing ? 'Transcribing…' : transcript ? 'Re-Transcribe Locally' : 'Generate Local Transcript'}
            </button>

            {transcript && (
              <button
                type="button"
                disabled={titling}
                onClick={() => void handleAutoTitle()}
                style={{
                  padding: '5px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-surface)',
                  color: 'var(--ink)',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {titling ? 'Titling…' : 'Auto Title'}
              </button>
            )}

            <button
              type="button"
              onClick={onOpenAiModels}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-surface)',
                color: 'var(--ink)',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              Manage AI Models
            </button>
          </div>
        </div>

        {!transcript ? (
          <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-muted)' }}>
            Generate a local transcript (using open-weight <code>whisper.cpp</code>) to unlock
            edit-by-transcript, one-click filler/pause removal, auto-titling, and synced viewer
            captions.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
              <button
                type="button"
                disabled={activeFillerIntervals.length === 0}
                onClick={() =>
                  cutWordIntervals(
                    activeFillerIntervals,
                    `${activeFillerIntervals.length} filler word(s)`
                  )
                }
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--accent-border)',
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Remove Fillers ({activeFillerIntervals.length})
              </button>

              <button
                type="button"
                disabled={activePauseIntervals.length === 0}
                onClick={() =>
                  cutWordIntervals(
                    activePauseIntervals,
                    `${activePauseIntervals.length} long pause(s)`
                  )
                }
                style={{
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-chrome)',
                  color: 'var(--ink)',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Remove Long Pauses ({activePauseIntervals.length})
              </button>

              {selectedWordIds.size > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const selected = transcript.words.filter((w) => selectedWordIds.has(w.id));
                      cutWordIntervals(
                        selected.map((w) => ({ startMs: w.startMs, endMs: w.endMs })),
                        `${selected.length} selected word(s)`
                      );
                    }}
                    style={{ padding: '4px 10px', borderRadius: 6, border: 'none', background: 'var(--danger-solid)', color: '#FFFFFF', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Cut {selectedWordIds.size} Selected Word{selectedWordIds.size === 1 ? '' : 's'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedWordIds(new Set())}
                    style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink-secondary)', cursor: 'pointer' }}
                  >
                    Clear Selection
                  </button>
                </>
              )}

              <span style={{ color: 'var(--ink-muted)' }}>
                Click to select/seek · Shift+Click to select a phrase to cut
              </span>
            </div>

            <div
              style={{
                maxHeight: 160,
                overflowY: 'auto',
                lineHeight: 1.9,
                padding: 10,
                borderRadius: 8,
                background: 'var(--bg-subtle)',
                border: '1px solid var(--border)',
                fontSize: 13,
              }}
            >
              {transcript.words.map((w, idx) => {
                const kept = isWordKept(w.startMs, w.endMs);
                const filler = isFillerWord(w.startMs, w.endMs);
                const isSelected = selectedWordIds.has(w.id);
                const isPlaying = currentMs >= w.startMs && currentMs <= w.endMs;

                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={(e) => {
                      seekTo(w.startMs);
                      setSelectedWordIds((prev) => {
                        const next = new Set(prev);
                        if (e.shiftKey && lastClickedWordIdx !== null) {
                          const lo = Math.min(lastClickedWordIdx, idx);
                          const hi = Math.max(lastClickedWordIdx, idx);
                          for (let i = lo; i <= hi; i++) {
                            const item = transcript.words[i];
                            if (item) next.add(item.id);
                          }
                        } else if (next.has(w.id)) {
                          next.delete(w.id);
                        } else {
                          next.add(w.id);
                        }
                        return next;
                      });
                      setLastClickedWordIdx(idx);
                    }}
                    style={{
                      border: isSelected ? '1px solid var(--accent-solid)' : '1px solid transparent',
                      background: isSelected
                        ? 'var(--accent-soft)'
                        : isPlaying
                          ? 'var(--bg-chrome)'
                          : filler && kept
                            ? 'var(--danger-soft)'
                            : 'transparent',
                      color: kept ? 'var(--ink)' : 'var(--ink-muted)',
                      fontWeight: isPlaying ? 600 : 400,
                      textDecoration: kept ? 'none' : 'line-through',
                      borderRadius: 4,
                      padding: '1px 4px',
                      marginRight: 2,
                      cursor: 'pointer',
                      fontSize: 13,
                    }}
                  >
                    {w.text}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Speed & Export Actions */}
      <section
        className="yarn-panel"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Playback Speed:</span>
          {PLAYBACK_SPEEDS.map((s: PlaybackSpeed) => (
            <button
              key={s}
              type="button"
              onClick={() => commitEdlChange({ ...edl, speed: s })}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-strong)',
                background: edl.speed === s ? 'var(--ink)' : 'var(--bg-surface)',
                color: edl.speed === s ? 'var(--bg-surface)' : 'var(--ink)',
                fontWeight: edl.speed === s ? 600 : 400,
                cursor: 'pointer',
                fontSize: 13,
              }}
            >
              {s}x
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={exporting || sharing}
            onClick={() => void handleExportLocal()}
            style={{
              padding: '8px 14px',
              borderRadius: 8,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              fontWeight: 600,
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            {exporting ? 'Exporting…' : 'Export Edited MP4'}
          </button>
          <button
            type="button"
            disabled={exporting || sharing}
            onClick={() => void handleSaveAndShare()}
            style={{
              padding: '8px 16px',
              borderRadius: 8,
              border: 'none',
              background: 'var(--accent-solid)',
              color: '#1C1C1E',
              fontWeight: 600,
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            {sharing ? 'Sharing…' : 'Save & Share Instant Link'}
          </button>
        </div>
      </section>

      <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
        {statusMessage}
        {lastExport && (
          <span style={{ marginLeft: 8 }}>
            Saved to <code>{lastExport.outputPath}</code>
          </span>
        )}
      </div>
    </div>
  );
}
