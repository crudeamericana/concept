import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ALLOWED_REACTIONS,
  PLAYBACK_SPEEDS,
  TranscriptSchema,
  type AllowedReaction,
  type PlaybackSpeed,
  type PublicComment,
  type PublicReaction,
  type PublicVideoPayload,
  type Transcript,
} from '@yarn/shared';
import {
  GuideHttpError,
  GuideViewer,
  getUploadPollDelayMs,
  isAbortError,
  resolveUploadPollErrorMessage,
  shouldRetryUploadPoll,
} from './GuideViewer.js';
import { computeMarkerPercent, formatTimeMs, transcriptToWebVtt } from './viewerUtils.js';
import { YarnIcon } from './YarnIcon.js';

const VIEWER_NAME_KEY = 'yarn_viewer_name';

function safeGetStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeSetStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Restricted storage / Safari private mode
  }
}

function getGuideIdFromPath(): string | null {
  const m = /^\/g\/([A-Za-z0-9_-]{8,16})\/?$/.exec(window.location.pathname);
  return m?.[1] ?? null;
}

function getVideoIdFromPath(): string | null {
  const seg = window.location.pathname.replace(/^\/+|\/+$/g, '');
  return seg.length >= 8 ? seg : null;
}

function clampMarkerPercent(pct: number): number {
  return Math.min(98, Math.max(2, pct));
}

export function getBillingReturnStatus(search: string): 'success' | 'canceled' | null {
  const value = new URLSearchParams(search).get('billing');
  return value === 'success' || value === 'canceled' ? value : null;
}

export function App() {
  const guideId = getGuideIdFromPath();
  const apiBase =
    (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

  if (guideId) {
    return <GuideViewer guideId={guideId} apiBase={apiBase} />;
  }
  return <VideoViewer apiBase={apiBase} />;
}

function VideoViewer({ apiBase }: { apiBase: string }) {
  const videoId = getVideoIdFromPath();
  const authorInputId = useId();
  const commentBodyId = useId();
  const reportReasonId = useId();
  const reportDetailsId = useId();

  const [video, setVideo] = useState<PublicVideoPayload | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const [transcriptStatus, setTranscriptStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [captionTrackUrl, setCaptionTrackUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [videoPlaybackError, setVideoPlaybackError] = useState(false);

  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [sidebarTab, setSidebarTab] = useState<'comments' | 'transcript'>('comments');
  const [transcriptQuery, setTranscriptQuery] = useState('');

  const [authorName, setAuthorName] = useState<string>(() => safeGetStorage(VIEWER_NAME_KEY));
  const [commentBody, setCommentBody] = useState('');
  const [pinTimestamp, setPinTimestamp] = useState(true);
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [reactionPulse, setReactionPulse] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [copiedLink, setCopiedLink] = useState<'idle' | 'copied' | 'failed'>('idle');

  const [showReportModal, setShowReportModal] = useState(false);
  const [reportReason, setReportReason] = useState<'spam' | 'copyright' | 'harassment' | 'illegal' | 'other'>('spam');
  const [reportDetails, setReportDetails] = useState('');
  const [submittingReport, setSubmittingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportSubmitted, setReportSubmitted] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timelineBarRef = useRef<HTMLDivElement | null>(null);
  const reportDialogRef = useRef<HTMLDialogElement | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const copiedLinkTimerRef = useRef<number | null>(null);

  useEffect(() => {
    document.title = video?.title ? `${video.title} — Yarn` : 'Yarn';
  }, [video?.title]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      if (copiedLinkTimerRef.current !== null) window.clearTimeout(copiedLinkTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!videoId) return;
    let cancelled = false;
    let pollTimer: number | undefined;
    let activeController: AbortController | null = null;
    let pollFailures = 0;

    async function load(isPoll = false) {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId!)}`, {
          signal: controller.signal,
        });
        if (cancelled || controller.signal.aborted) return;
        if (!res.ok) {
          throw new GuideHttpError(
            res.status === 404 ? 'Recording not found.' : `Failed to load recording (${res.status}).`,
            res.status
          );
        }
        const data = (await res.json()) as PublicVideoPayload;
        if (cancelled || controller.signal.aborted) return;
        setVideo(data);
        setDurationMs(data.durationMs);
        setError(null);
        setVideoPlaybackError(false);
        if (data.status === 'uploading') {
          pollFailures = 0;
          pollTimer = window.setTimeout(() => {
            void load(true);
          }, getUploadPollDelayMs(0));
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted || isAbortError(err)) return;
        const status = err instanceof GuideHttpError ? err.status : null;
        if (isPoll && shouldRetryUploadPoll(status, pollFailures)) {
          pollFailures += 1;
          pollTimer = window.setTimeout(() => {
            void load(true);
          }, getUploadPollDelayMs(pollFailures));
          return;
        }
        setError(
          err instanceof GuideHttpError || isPoll
            ? resolveUploadPollErrorMessage(err, isPoll, pollFailures)
            : 'Unable to reach video server.'
        );
      }
    }

    void load(false);
    return () => {
      cancelled = true;
      activeController?.abort();
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  }, [apiBase, videoId, reloadNonce]);

  // Load optional synced transcript JSON & build client-side WebVTT closed caption Blob
  useEffect(() => {
    if (!video?.transcriptUrl) {
      setTranscript(null);
      setCaptionTrackUrl(null);
      setTranscriptStatus('idle');
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    setTranscriptStatus('loading');

    void fetch(video.transcriptUrl, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((raw) => {
        if (cancelled || controller.signal.aborted) return;
        const parsed = TranscriptSchema.safeParse(raw);
        if (!parsed.success) {
          setTranscriptStatus('error');
          return;
        }
        setTranscript(parsed.data);
        const vtt = transcriptToWebVtt(parsed.data);
        objectUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
        setCaptionTrackUrl(objectUrl);
        setTranscriptStatus('loaded');
      })
      .catch((err) => {
        if (!cancelled && !controller.signal.aborted && !isAbortError(err)) {
          setTranscriptStatus('error');
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
      setCaptionTrackUrl(null);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [video?.transcriptUrl]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed]);

  // Native <dialog> modal lifecycle + Safari light-dismiss fallback for closedby="any"
  useEffect(() => {
    const dialog = reportDialogRef.current;
    if (!dialog) return;

    if (showReportModal) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }

    if (typeof HTMLDialogElement === 'undefined' || 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }

    const outside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = outside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && outside(e) && dialog.open) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [showReportModal]);

  // Keyboard shortcuts (Space/K play-pause, J/L or arrows +/-5s, M mute, F fullscreen)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showReportModal || e.metaKey || e.ctrlKey || e.altKey) return;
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
      const el = videoRef.current;
      if (!el) return;

      const isInteractiveControl =
        target?.tagName === 'BUTTON' || target?.tagName === 'A' || target?.tagName === 'VIDEO';

      if (e.key === ' ') {
        if (isInteractiveControl) return;
        e.preventDefault();
        if (el.paused) void el.play();
        else el.pause();
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (el.paused) void el.play();
        else el.pause();
      } else if ((e.key === 'ArrowLeft' && target?.tagName !== 'VIDEO') || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        el.currentTime = Math.max(0, el.currentTime - 5);
      } else if ((e.key === 'ArrowRight' && target?.tagName !== 'VIDEO') || e.key.toLowerCase() === 'l') {
        e.preventDefault();
        el.currentTime = Math.min(el.duration || Infinity, el.currentTime + 5);
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        el.muted = !el.muted;
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (document.fullscreenElement) {
          void document.exitFullscreen();
        } else {
          void el.requestFullscreen?.();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showReportModal]);

  const reactionCounts = useMemo(() => {
    const counts = new Map<AllowedReaction, number>();
    for (const rx of video?.reactions ?? []) {
      counts.set(rx.emoji, (counts.get(rx.emoji) ?? 0) + 1);
    }
    return counts;
  }, [video?.reactions]);

  const effectiveDurationMs = Math.max(durationMs, video?.durationMs ?? 0, 1);

  // Cluster reactions into 3% timeline buckets so identical timestamps never stack invisibly
  const clusteredReactions = useMemo(() => {
    const clusters: {
      key: string;
      pct: number;
      timestampMs: number;
      emojis: string[];
      count: number;
    }[] = [];
    for (const rx of video?.reactions ?? []) {
      const pct = clampMarkerPercent(computeMarkerPercent(rx.timestampMs, effectiveDurationMs));
      const existing = clusters.find((c) => Math.abs(c.pct - pct) < 3.2);
      if (existing) {
        existing.count += 1;
        if (!existing.emojis.includes(rx.emoji) && existing.emojis.length < 2) {
          existing.emojis.push(rx.emoji);
        }
      } else {
        clusters.push({
          key: rx.id,
          pct,
          timestampMs: rx.timestampMs,
          emojis: [rx.emoji],
          count: 1,
        });
      }
    }
    return clusters;
  }, [video?.reactions, effectiveDurationMs]);

  const filteredTranscriptWords = useMemo(() => {
    if (!transcript) return [];
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return transcript.words;
    return transcript.words.filter((w) => w.text.toLowerCase().includes(q));
  }, [transcript, transcriptQuery]);

  const seekToMs = useCallback((ms: number) => {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, ms / 1000);
    setCurrentTimeMs(ms);
    void el.play().catch(() => undefined);
  }, []);

  function showPulse(kind: 'ok' | 'error', text: string) {
    setReactionPulse({ kind, text });
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => setReactionPulse(null), 1800);
  }

  async function handleAddReaction(emoji: AllowedReaction) {
    if (!videoId || !video) return;
    const ts = Math.round(currentTimeMs);

    try {
      const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId)}/reactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji, timestampMs: ts }),
      });
      if (!res.ok) {
        showPulse('error', res.status === 429 ? 'Slow down a moment…' : 'Could not save reaction.');
        return;
      }
      const created = (await res.json()) as PublicReaction;
      setVideo((prev) =>
        prev ? { ...prev, reactions: [...prev.reactions, created] } : prev
      );
      showPulse('ok', `${emoji} at ${formatTimeMs(ts)}`);
    } catch {
      showPulse('error', 'Network error while saving reaction.');
    }
  }

  async function handlePostComment(e: React.FormEvent) {
    e.preventDefault();
    if (!videoId || !video) return;
    const cleanName = authorName.trim();
    const cleanBody = commentBody.trim();
    if (!cleanName || !cleanBody) {
      setCommentError('Enter your name and a comment.');
      return;
    }

    safeSetStorage(VIEWER_NAME_KEY, cleanName);
    setSubmittingComment(true);
    setCommentError(null);

    try {
      const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authorName: cleanName,
          body: cleanBody,
          timestampMs: pinTimestamp ? Math.round(currentTimeMs) : null,
        }),
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => 'Failed to post comment');
        let msg = raw;
        try {
          const parsed = JSON.parse(raw) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          // Keep plain text
        }
        setCommentError(msg);
        return;
      }
      const created = (await res.json()) as PublicComment;
      setVideo((prev) =>
        prev ? { ...prev, comments: [...prev.comments, created] } : prev
      );
      setCommentBody('');
    } catch {
      setCommentError('Network error while posting comment.');
    } finally {
      setSubmittingComment(false);
    }
  }

  async function handleSubmitReport(e: React.FormEvent) {
    e.preventDefault();
    if (!videoId || submittingReport) return;
    setSubmittingReport(true);
    setReportError(null);
    try {
      const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId)}/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: reportReason, details: reportDetails.trim() || undefined }),
      });
      if (!res.ok) {
        setReportError(
          res.status === 429
            ? 'Too many reports submitted recently. Please wait and try again.'
            : `Report failed (${res.status}). Please try again.`
        );
        return;
      }
      setReportSubmitted(true);
    } catch {
      setReportError('Network error while submitting report.');
    } finally {
      setSubmittingReport(false);
    }
  }

  if (!videoId) {
    const billingStatus = getBillingReturnStatus(window.location.search);
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
        {billingStatus === 'success' && (
          <div
            role="status"
            style={{
              margin: '0 0 18px',
              padding: '14px 16px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--success-soft)',
              border: '1px solid var(--success-border)',
              color: 'var(--ink)',
            }}
          >
            <strong style={{ display: 'block', marginBottom: 4, color: 'var(--success)' }}>
              Checkout complete
            </strong>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--ink-secondary)' }}>
              Your Paid Hosting checkout completed and your account is being updated. Return to the
              Yarn desktop app and click <strong>Refresh</strong> under Storage &amp; Billing.
            </p>
          </div>
        )}
        {billingStatus === 'canceled' && (
          <div
            role="status"
            style={{
              margin: '0 0 18px',
              padding: '14px 16px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--ink)',
            }}
          >
            <strong style={{ display: 'block', marginBottom: 4, color: 'var(--ink)' }}>
              Checkout canceled
            </strong>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--ink-secondary)' }}>
              No charge was made and you remain on your current plan. You can return to the Yarn
              desktop app and upgrade anytime.
            </p>
          </div>
        )}
        <h1 style={{ margin: '0 0 8px', fontSize: 22 }}>Shared recordings, kept simple.</h1>
        <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
          Open a shared link (e.g. <code>/&lt;video-id&gt;</code>) to watch, react, and leave
          timestamped comments — no account required.
        </p>
      </main>
    );
  }

  if (error) {
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
        <h1 style={{ margin: '0 0 8px', fontSize: 20 }}>Recording Unavailable</h1>
        <p style={{ margin: '0 0 16px', color: 'var(--ink-secondary)' }}>{error}</p>
        <button
          type="button"
          onClick={() => {
            setError(null);
            setReloadNonce((n) => n + 1);
          }}
          style={{
            padding: '7px 14px',
            borderRadius: 8,
            border: '1px solid var(--border-strong)',
            background: 'var(--bg-surface)',
            color: 'var(--ink)',
            fontWeight: 600,
            fontSize: 13,
            cursor: 'pointer',
          }}
        >
          Retry
        </button>
      </main>
    );
  }

  if (!video) {
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
        <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>Loading recording…</p>
      </main>
    );
  }

  if (video.status === 'uploading') {
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
        <h1 style={{ margin: '0 0 8px', fontSize: 20 }}>{video.title}</h1>
        <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
          The creator is finishing uploading this recording. Playback will appear automatically as
          soon as it is ready…
        </p>
      </main>
    );
  }

  if (video.status === 'expired') {
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
        <h1 style={{ margin: '0 0 8px', fontSize: 20 }}>{video.title}</h1>
        <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
          This free-tier recording has expired. The creator can restore this exact link from their
          local Yarn desktop library or move it to BYO / Paid permanent hosting.
        </p>
      </main>
    );
  }

  return (
    <div className="viewer-shell">
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 16,
          marginBottom: 18,
          paddingBottom: 14,
          borderBottom: '1px solid var(--border)',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <div className="viewer-brand" style={{ marginBottom: 4 }}>
            <YarnIcon size={18} />
            <span>Yarn</span>
          </div>
          <h1 style={{ margin: 0, fontSize: 22 }}>{video.title}</h1>
          <div style={{ fontSize: 13, color: 'var(--ink-muted)', marginTop: 4 }}>
            {video.storageTier === 'free' && video.expiresAt
              ? `Free hosted · expires ${new Date(video.expiresAt).toLocaleDateString()}`
              : video.storageTier === 'byo'
                ? 'BYO hosted · permanent link'
                : 'Paid hosted · permanent link'}{' '}
            · {formatTimeMs(effectiveDurationMs)}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={async () => {
              try {
                if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
                await navigator.clipboard.writeText(window.location.href);
                setCopiedLink('copied');
              } catch {
                setCopiedLink('failed');
              }
              if (copiedLinkTimerRef.current !== null) window.clearTimeout(copiedLinkTimerRef.current);
              copiedLinkTimerRef.current = window.setTimeout(() => setCopiedLink('idle'), 2000);
            }}
            style={{
              padding: '7px 14px',
              borderRadius: 8,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              fontWeight: 600,
              cursor: 'pointer',
              fontSize: 13,
            }}
          >
            {copiedLink === 'copied'
              ? 'Link Copied!'
              : copiedLink === 'failed'
                ? 'Copy Failed'
                : 'Copy Link'}
          </button>
          <button
            type="button"
            onClick={() => {
              setReportSubmitted(false);
              setReportError(null);
              setReportDetails('');
              setReportReason('spam');
              setShowReportModal(true);
            }}
            style={{
              padding: '7px 12px',
              borderRadius: 8,
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              color: 'var(--ink-secondary)',
              cursor: 'pointer',
              fontSize: 13,
            }}
          >
            Report
          </button>
        </div>
      </header>

      <main className="viewer-grid">
        <section>
          {video.mediaUrl && (
            videoPlaybackError ? (
              <div
                role="alert"
                style={{
                  border: '1px solid var(--danger-border)',
                  background: 'var(--danger-soft)',
                  color: 'var(--danger)',
                  borderRadius: 12,
                  padding: 24,
                  textAlign: 'center',
                }}
              >
                <p style={{ margin: '0 0 10px', fontWeight: 600 }}>
                  Could not load the video stream.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setVideoPlaybackError(false);
                    videoRef.current?.load();
                  }}
                  style={{
                    padding: '6px 14px',
                    borderRadius: 8,
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink)',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Retry Video
                </button>
              </div>
            ) : (
              <video
                ref={videoRef}
                src={video.mediaUrl}
                poster={video.thumbnailUrl ?? undefined}
                controls
                playsInline
                onError={() => setVideoPlaybackError(true)}
                onTimeUpdate={(e) => setCurrentTimeMs(e.currentTarget.currentTime * 1000)}
                onLoadedMetadata={(e) => {
                  e.currentTarget.playbackRate = speed;
                  if (Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0) {
                    setDurationMs(e.currentTarget.duration * 1000);
                  }
                }}
                style={{ width: '100%', borderRadius: 12, background: '#000', display: 'block' }}
              >
                {captionTrackUrl && (
                  <track kind="captions" src={captionTrackUrl} srcLang="en" label="English" default />
                )}
              </video>
            )
          )}

          {/* Interactive timeline marker strip for seeking, comments & clustered emoji reactions */}
          <div
            ref={timelineBarRef}
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('button')) return;
              const box = timelineBarRef.current?.getBoundingClientRect();
              if (!box || box.width <= 0) return;
              const ratio = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
              seekToMs(Math.round(ratio * effectiveDurationMs));
            }}
            style={{
              position: 'relative',
              height: 30,
              marginTop: 10,
              background: 'var(--bg-chrome)',
              borderRadius: 8,
              border: '1px solid var(--border)',
              cursor: 'pointer',
              overflow: 'hidden',
            }}
            title="Click anywhere to seek, or click any marker to jump to that moment"
          >
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: `${computeMarkerPercent(currentTimeMs, effectiveDurationMs)}%`,
                background: 'var(--accent-soft)',
                borderRadius: 8,
                pointerEvents: 'none',
              }}
            />
            {clusteredReactions.map((cluster) => (
              <button
                key={cluster.key}
                type="button"
                onClick={() => seekToMs(cluster.timestampMs)}
                title={`${cluster.emojis.join('')} (${cluster.count}) at ${formatTimeMs(cluster.timestampMs)}`}
                style={{
                  position: 'absolute',
                  left: `${cluster.pct}%`,
                  top: '50%',
                  transform: 'translate(-50%, -50%)',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  borderRadius: 999,
                  cursor: 'pointer',
                  fontSize: 12,
                  lineHeight: 1,
                  padding: '2px 5px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 2,
                }}
              >
                <span>{cluster.emojis[0]}</span>
                {cluster.count > 1 && (
                  <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--ink-secondary)' }}>
                    {cluster.count}
                  </span>
                )}
              </button>
            ))}
            {video.comments
              .filter((c) => c.timestampMs !== null)
              .map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => seekToMs(c.timestampMs!)}
                  aria-label={`Comment by ${c.authorName} at ${formatTimeMs(c.timestampMs!)}`}
                  title={`${c.authorName} at ${formatTimeMs(c.timestampMs!)}: ${c.body}`}
                  style={{
                    position: 'absolute',
                    left: `${clampMarkerPercent(computeMarkerPercent(c.timestampMs!, effectiveDurationMs))}%`,
                    top: 3,
                    transform: 'translateX(-50%)',
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    border: '1px solid var(--bg-surface)',
                    background: 'var(--accent-solid)',
                    cursor: 'pointer',
                    padding: 0,
                  }}
                />
              ))}
          </div>

          {/* Emoji Reaction Bar + Playback Speed + PiP */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginTop: 12,
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              {ALLOWED_REACTIONS.map((emoji) => {
                const count = reactionCounts.get(emoji) ?? 0;
                return (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => void handleAddReaction(emoji)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      fontSize: 16,
                      padding: '5px 10px',
                      borderRadius: 999,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      cursor: 'pointer',
                    }}
                  >
                    <span>{emoji}</span>
                    {count > 0 && <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>{count}</span>}
                  </button>
                );
              })}
              {reactionPulse && (
                <span
                  role="status"
                  style={{
                    fontSize: 12,
                    color: reactionPulse.kind === 'error' ? 'var(--danger)' : 'var(--accent)',
                    fontWeight: 600,
                  }}
                >
                  {reactionPulse.text}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              {PLAYBACK_SPEEDS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSpeed(s)}
                  style={{
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-strong)',
                    background: speed === s ? 'var(--ink)' : 'var(--bg-surface)',
                    color: speed === s ? 'var(--bg-surface)' : 'var(--ink)',
                    fontWeight: speed === s ? 600 : 400,
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  {s}x
                </button>
              ))}
              {typeof document !== 'undefined' && 'pictureInPictureEnabled' in document && (
                <button
                  type="button"
                  onClick={() => {
                    const el = videoRef.current;
                    if (!el) return;
                    if (document.pictureInPictureElement) {
                      void document.exitPictureInPicture();
                    } else {
                      void el.requestPictureInPicture?.().catch(() => undefined);
                    }
                  }}
                  style={{
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink)',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  PiP
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Right Sidebar: Timestamped Comments & Synced Transcript */}
        <aside
          style={{
            border: '1px solid var(--border)',
            borderRadius: 12,
            padding: 14,
            background: 'var(--bg-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              onClick={() => setSidebarTab('comments')}
              style={{
                flex: 1,
                padding: '6px 10px',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
                background: sidebarTab === 'comments' ? 'var(--ink)' : 'var(--bg-surface)',
                color: sidebarTab === 'comments' ? 'var(--bg-surface)' : 'var(--ink)',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              Comments ({video.comments.length})
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab('transcript')}
              style={{
                flex: 1,
                padding: '6px 10px',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
                background: sidebarTab === 'transcript' ? 'var(--ink)' : 'var(--bg-surface)',
                color: sidebarTab === 'transcript' ? 'var(--bg-surface)' : 'var(--ink)',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              Transcript
            </button>
          </div>

          {sidebarTab === 'comments' ? (
            <>
              <form onSubmit={(e) => void handlePostComment(e)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label htmlFor={authorInputId} className="visually-hidden">
                  Your display name
                </label>
                <input
                  id={authorInputId}
                  autoComplete="name"
                  value={authorName}
                  onChange={(e) => setAuthorName(e.target.value)}
                  placeholder="Your display name (no account needed)"
                  maxLength={64}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
                />
                <label htmlFor={commentBodyId} className="visually-hidden">
                  Comment
                </label>
                <textarea
                  id={commentBodyId}
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  placeholder="Add a comment…"
                  rows={2}
                  maxLength={2000}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13, resize: 'vertical' }}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={pinTimestamp}
                      onChange={(e) => setPinTimestamp(e.target.checked)}
                    />{' '}
                    Pin at {formatTimeMs(currentTimeMs)}
                  </label>
                  <button
                    type="submit"
                    disabled={submittingComment}
                    style={{
                      padding: '6px 12px',
                      borderRadius: 8,
                      border: 'none',
                      background: 'var(--accent-solid)',
                      color: '#1C1C1E',
                      fontWeight: 600,
                      fontSize: 13,
                      cursor: 'pointer',
                    }}
                  >
                    {submittingComment ? 'Posting…' : 'Post'}
                  </button>
                </div>
                {commentError && (
                  <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
                    {commentError}
                  </div>
                )}
              </form>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 420, overflowY: 'auto' }}>
                {video.comments.length === 0 ? (
                  <p style={{ fontSize: 13, color: 'var(--ink-muted)', margin: '8px 0' }}>
                    No comments yet. Be the first to leave feedback!
                  </p>
                ) : (
                  video.comments.map((cm) => (
                    <div
                      key={cm.id}
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        borderRadius: 8,
                        padding: 10,
                        fontSize: 13,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                        <strong>{cm.authorName}</strong>
                        {cm.timestampMs !== null && (
                          <button
                            type="button"
                            onClick={() => seekToMs(cm.timestampMs!)}
                            style={{
                              background: 'var(--accent-soft)',
                              color: 'var(--accent)',
                              border: 'none',
                              borderRadius: 999,
                              padding: '2px 8px',
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            {formatTimeMs(cm.timestampMs)}
                          </button>
                        )}
                      </div>
                      <div style={{ whiteSpace: 'pre-wrap', color: 'var(--ink)' }}>{cm.body}</div>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {transcriptStatus === 'loading' ? (
                <p style={{ fontSize: 13, color: 'var(--ink-muted)', margin: '8px 0' }}>
                  Loading transcript…
                </p>
              ) : transcriptStatus === 'error' ? (
                <p style={{ fontSize: 13, color: 'var(--danger)', margin: '8px 0' }}>
                  Transcript could not be loaded.
                </p>
              ) : !transcript ? (
                <p style={{ fontSize: 13, color: 'var(--ink-muted)', margin: '8px 0' }}>
                  No transcript was included with this recording.
                </p>
              ) : (
                <>
                  <input
                    type="search"
                    aria-label="Search transcript"
                    value={transcriptQuery}
                    onChange={(e) => setTranscriptQuery(e.target.value)}
                    placeholder="Search transcript…"
                    style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
                  />
                  {filteredTranscriptWords.length === 0 ? (
                    <p style={{ fontSize: 13, color: 'var(--ink-muted)', margin: '8px 0' }}>
                      No words match &ldquo;{transcriptQuery.trim()}&rdquo;.
                    </p>
                  ) : (
                    <div style={{ lineHeight: 1.7, fontSize: 13, maxHeight: 420, overflowY: 'auto' }}>
                      {filteredTranscriptWords.map((w) => {
                        const active = currentTimeMs >= w.startMs && currentTimeMs <= w.endMs;
                        return (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => seekToMs(w.startMs)}
                            style={{
                              border: 'none',
                              background: active ? 'var(--accent-soft)' : 'transparent',
                              color: 'var(--ink)',
                              fontWeight: active ? 600 : 400,
                              borderRadius: 4,
                              padding: '1px 3px',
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
                  )}
                </>
              )}
            </div>
          )}
        </aside>
      </main>

      <dialog
        ref={reportDialogRef}
        className="yarn-dialog"
        aria-labelledby="report-dialog-title"
        onClose={() => setShowReportModal(false)}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            padding: 20,
            width: 360,
            maxWidth: '90vw',
            boxShadow: '0 20px 50px rgba(0,0,0,0.3)',
          }}
        >
          <h1 id="report-dialog-title" style={{ marginTop: 0, fontSize: 18 }}>
            Report Recording
          </h1>
          {reportSubmitted ? (
            <div>
              <p style={{ fontSize: 14, color: 'var(--ink-secondary)' }}>
                Thanks — your report has been logged for review.
              </p>
              <button
                type="button"
                autoFocus
                onClick={() => reportDialogRef.current?.close()}
                style={{
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-chrome)',
                  color: 'var(--ink)',
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                Close
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmitReport(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label htmlFor={reportReasonId} className="visually-hidden">
                Report reason
              </label>
              <select
                id={reportReasonId}
                autoFocus
                value={reportReason}
                onChange={(e) => setReportReason(e.target.value as typeof reportReason)}
                style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-strong)' }}
              >
                <option value="spam">Spam or scam</option>
                <option value="copyright">Copyright / DMCA</option>
                <option value="harassment">Harassment</option>
                <option value="illegal">Illegal content</option>
                <option value="other">Other</option>
              </select>
              <label htmlFor={reportDetailsId} className="visually-hidden">
                Optional details
              </label>
              <textarea
                id={reportDetailsId}
                value={reportDetails}
                onChange={(e) => setReportDetails(e.target.value)}
                placeholder="Optional details…"
                rows={3}
                maxLength={1000}
                style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-strong)' }}
              />
              {reportError && (
                <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
                  {reportError}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  disabled={submittingReport}
                  onClick={() => reportDialogRef.current?.close()}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink)',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingReport}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 6,
                    border: 'none',
                    background: 'var(--danger-solid)',
                    color: '#FFFFFF',
                    fontWeight: 600,
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  {submittingReport ? 'Submitting…' : 'Submit Report'}
                </button>
              </div>
            </form>
          )}
        </div>
      </dialog>
    </div>
  );
}
