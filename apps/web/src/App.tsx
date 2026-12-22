import { useEffect, useMemo, useRef, useState } from 'react';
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
import { computeMarkerPercent, formatTimeMs, transcriptToWebVtt } from './viewerUtils.js';
import { YarnIcon } from './YarnIcon.js';

const VIEWER_NAME_KEY = 'yarn_viewer_name';

function getVideoIdFromPath(): string | null {
  const seg = window.location.pathname.replace(/^\/+|\/+$/g, '');
  return seg.length >= 8 ? seg : null;
}

export function App() {
  const videoId = getVideoIdFromPath();
  const apiBase =
    (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

  const [video, setVideo] = useState<PublicVideoPayload | null>(null);
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const [captionTrackUrl, setCaptionTrackUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [sidebarTab, setSidebarTab] = useState<'comments' | 'transcript'>('comments');
  const [transcriptQuery, setTranscriptQuery] = useState('');

  const [authorName, setAuthorName] = useState<string>(
    () => window.localStorage.getItem(VIEWER_NAME_KEY) ?? ''
  );
  const [commentBody, setCommentBody] = useState('');
  const [pinTimestamp, setPinTimestamp] = useState(true);
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [reactionPulse, setReactionPulse] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const [showReportModal, setShowReportModal] = useState(false);
  const [reportReason, setReportReason] = useState<'spam' | 'copyright' | 'harassment' | 'illegal' | 'other'>('spam');
  const [reportDetails, setReportDetails] = useState('');
  const [reportSubmitted, setReportSubmitted] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!videoId) return;
    let cancelled = false;
    let pollTimer: number | undefined;

    async function load() {
      try {
        const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId!)}`);
        if (!res.ok) {
          if (!cancelled) {
            setError(res.status === 404 ? 'Recording not found.' : 'Failed to load recording.');
          }
          return;
        }
        const data = (await res.json()) as PublicVideoPayload;
        if (!cancelled) {
          setVideo(data);
          setDurationMs(data.durationMs);
          setError(null);
          if (data.status === 'uploading') {
            pollTimer = window.setTimeout(load, 3500);
          }
        }
      } catch {
        if (!cancelled) setError('Unable to reach video server.');
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  }, [apiBase, videoId]);

  // Load optional synced transcript JSON & build client-side WebVTT closed caption Blob
  useEffect(() => {
    if (!video?.transcriptUrl) {
      setTranscript(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;

    void fetch(video.transcriptUrl)
      .then((res) => (res.ok ? res.json() : null))
      .then((raw) => {
        if (cancelled || !raw) return;
        const parsed = TranscriptSchema.safeParse(raw);
        if (!parsed.success) return;
        setTranscript(parsed.data);
        const vtt = transcriptToWebVtt(parsed.data);
        objectUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
        setCaptionTrackUrl(objectUrl);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [video?.transcriptUrl]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed]);

  // Keyboard shortcuts (Space/K play-pause, J/L or arrows +/-5s, M mute, F fullscreen)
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
      const el = videoRef.current;
      if (!el) return;

      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (el.paused) void el.play();
        else el.pause();
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        el.currentTime = Math.max(0, el.currentTime - 5);
      } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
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
  }, []);

  const reactionCounts = useMemo(() => {
    const counts = new Map<AllowedReaction, number>();
    for (const rx of video?.reactions ?? []) {
      counts.set(rx.emoji, (counts.get(rx.emoji) ?? 0) + 1);
    }
    return counts;
  }, [video?.reactions]);

  const filteredTranscriptWords = useMemo(() => {
    if (!transcript) return [];
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return transcript.words;
    return transcript.words.filter((w) => w.text.toLowerCase().includes(q));
  }, [transcript, transcriptQuery]);

  function seekToMs(ms: number) {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, ms / 1000);
    setCurrentTimeMs(ms);
    void el.play().catch(() => undefined);
  }

  async function handleAddReaction(emoji: AllowedReaction) {
    if (!videoId || !video) return;
    const ts = Math.round(currentTimeMs);
    setReactionPulse(`${emoji} at ${formatTimeMs(ts)}`);
    window.setTimeout(() => setReactionPulse(null), 1400);

    try {
      const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId)}/reactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji, timestampMs: ts }),
      });
      if (!res.ok) return;
      const created = (await res.json()) as PublicReaction;
      setVideo((prev) =>
        prev ? { ...prev, reactions: [...prev.reactions, created] } : prev
      );
    } catch {
      // Non-fatal network error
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

    window.localStorage.setItem(VIEWER_NAME_KEY, cleanName);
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
        const msg = await res.text().catch(() => 'Failed to post comment');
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
    if (!videoId) return;
    await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId)}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: reportReason, details: reportDetails.trim() || undefined }),
    }).catch(() => undefined);
    setReportSubmitted(true);
  }

  if (!videoId) {
    return (
      <main className="viewer-card">
        <div className="viewer-brand">
          <YarnIcon size={22} />
          <span>Yarn</span>
        </div>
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
        <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>{error}</p>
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

  const effectiveDurationMs = Math.max(durationMs, video.durationMs, 1);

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
            onClick={() => {
              void navigator.clipboard?.writeText(window.location.href);
              setCopiedLink(true);
              window.setTimeout(() => setCopiedLink(false), 1800);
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
            {copiedLink ? 'Link Copied!' : 'Copy Link'}
          </button>
          <button
            type="button"
            onClick={() => {
              setReportSubmitted(false);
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

      <div className="viewer-grid">
        <section>
          {video.mediaUrl && (
            <video
              ref={videoRef}
              src={video.mediaUrl}
              poster={video.thumbnailUrl ?? undefined}
              controls
              playsInline
              onTimeUpdate={(e) => setCurrentTimeMs(e.currentTarget.currentTime * 1000)}
              onLoadedMetadata={(e) => {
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
          )}

          {/* Interactive timeline marker strip for comments & emoji reactions */}
          <div
            style={{
              position: 'relative',
              height: 28,
              marginTop: 10,
              background: 'var(--bg-chrome)',
              borderRadius: 8,
              border: '1px solid var(--border)',
            }}
            title="Click any marker to jump to that moment"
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
            {video.reactions.map((rx) => (
              <button
                key={rx.id}
                type="button"
                onClick={() => seekToMs(rx.timestampMs)}
                title={`${rx.emoji} at ${formatTimeMs(rx.timestampMs)}`}
                style={{
                  position: 'absolute',
                  left: `${computeMarkerPercent(rx.timestampMs, effectiveDurationMs)}%`,
                  top: '50%',
                  transform: 'translate(-50%, -50%)',
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 13,
                  padding: 0,
                }}
              >
                {rx.emoji}
              </button>
            ))}
            {video.comments
              .filter((c) => c.timestampMs !== null)
              .map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => seekToMs(c.timestampMs!)}
                  title={`${c.authorName} at ${formatTimeMs(c.timestampMs!)}: ${c.body}`}
                  style={{
                    position: 'absolute',
                    left: `${computeMarkerPercent(c.timestampMs!, effectiveDurationMs)}%`,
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
                <span style={{ fontSize: 12, color: 'var(--accent)', fontWeight: 600 }}>
                  {reactionPulse}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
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
                      void el.requestPictureInPicture?.();
                    }
                  }}
                  style={{
                    padding: '4px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-surface)',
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
                <input
                  value={authorName}
                  onChange={(e) => setAuthorName(e.target.value)}
                  placeholder="Your display name (no account needed)"
                  maxLength={64}
                  style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
                />
                <textarea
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
                {commentError && <div style={{ fontSize: 12, color: '#dc2626' }}>{commentError}</div>}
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
              {!transcript ? (
                <p style={{ fontSize: 13, color: 'var(--ink-muted)', margin: '8px 0' }}>
                  No transcript was included with this recording.
                </p>
              ) : (
                <>
                  <input
                    type="search"
                    value={transcriptQuery}
                    onChange={(e) => setTranscriptQuery(e.target.value)}
                    placeholder="Search transcript…"
                    style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
                  />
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
                </>
              )}
            </div>
          )}
        </aside>
      </div>

      {showReportModal && (
        <div
          onClick={() => setShowReportModal(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 50,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-surface)',
              borderRadius: 12,
              padding: 20,
              width: 360,
              maxWidth: '90vw',
            }}
          >
            <h3 style={{ marginTop: 0 }}>Report Recording</h3>
            {reportSubmitted ? (
              <div>
                <p style={{ fontSize: 14 }}>Thanks — your report has been logged for review.</p>
                <button type="button" onClick={() => setShowReportModal(false)}>
                  Close
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSubmitReport(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <select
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
                <textarea
                  value={reportDetails}
                  onChange={(e) => setReportDetails(e.target.value)}
                  placeholder="Optional details…"
                  rows={3}
                  style={{ padding: 8, borderRadius: 6, border: '1px solid var(--border-strong)' }}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" onClick={() => setShowReportModal(false)}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    style={{
                      padding: '6px 12px',
                      borderRadius: 6,
                      border: 'none',
                      background: '#dc2626',
                      color: '#fff',
                      cursor: 'pointer',
                    }}
                  >
                    Submit Report
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
