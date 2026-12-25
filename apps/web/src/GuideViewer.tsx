import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { GuideDocumentSchema, sanitizeSafeUrl, type GuideDocument } from '@yarn/shared';
import { YarnIcon } from './YarnIcon.js';

interface PublicGuideComment {
  id: string;
  guideId: string;
  stepId: string | null;
  authorName: string;
  body: string;
  createdAt: number;
}

interface PublicGuideMeta {
  id: string;
  title: string;
  summary: string;
  stepCount: number;
  storageTier: 'free' | 'paid' | 'byo';
  manifestUrl: string | null;
  thumbnailUrl: string | null;
  status: 'uploading' | 'active' | 'expired' | 'deleted';
  expiresAt: number | null;
  createdAt: number;
  comments: PublicGuideComment[];
}

interface GuideViewerProps {
  guideId: string;
  apiBase: string;
}

const VIEWER_NAME_KEY = 'yarn_viewer_name';

function safeGetStorage(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeSetStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Restricted storage / Safari private mode
  }
}

export const MAX_UPLOAD_POLL_RETRIES = 6;
const UPLOAD_POLL_BASE_MS = 3500;
const UPLOAD_POLL_MAX_MS = 15000;

export function formatGuideDocumentTitle(title: string): string {
  const clean = title.trim();
  return clean ? `${clean} — Yarn` : 'Yarn Guide';
}

export function getUploadPollDelayMs(failedAttempts: number): number {
  const safeAttempts =
    Number.isFinite(failedAttempts) && failedAttempts > 0 ? failedAttempts : 0;
  return Math.min(Math.round(UPLOAD_POLL_BASE_MS * Math.pow(1.5, safeAttempts)), UPLOAD_POLL_MAX_MS);
}

export function isTransientPollStatus(status: number | null): boolean {
  return status === null || status === 429 || status >= 500;
}

export function shouldRetryUploadPoll(status: number | null, failedAttempts: number): boolean {
  if (!isTransientPollStatus(status)) {
    return false;
  }
  return failedAttempts < MAX_UPLOAD_POLL_RETRIES;
}

export function resolveUploadPollErrorMessage(
  err: unknown,
  isPoll: boolean,
  pollFailures: number
): string {
  const status = err instanceof GuideHttpError ? err.status : null;
  if (isPoll && isTransientPollStatus(status) && pollFailures >= MAX_UPLOAD_POLL_RETRIES) {
    return 'Unable to check guide status right now. Please refresh to try again.';
  }
  return err instanceof Error ? err.message : 'Unable to load guide.';
}

export function parseCommentErrorMessage(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const message = (payload as { error?: unknown }).error;
    if (typeof message === 'string') {
      const trimmed = message.trim();
      if (trimmed) return trimmed;
    }
  }
  return 'Could not post comment.';
}

export class GuideHttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export function GuideViewer({ guideId, apiBase }: GuideViewerProps) {
  const guideKey = `${apiBase}::${guideId}`;
  const effectGenerationRef = useRef(0);
  const commentAbortRef = useRef<AbortController | null>(null);
  const lightboxRef = useRef<HTMLDialogElement | null>(null);

  const authorInputId = useId();
  const stepInputId = useId();
  const stepListId = useId();
  const commentBodyId = useId();

  const [meta, setMeta] = useState<PublicGuideMeta | null>(null);
  const [manifest, setManifest] = useState<GuideDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const [authorName, setAuthorName] = useState(() => safeGetStorage(VIEWER_NAME_KEY));
  const [commentBody, setCommentBody] = useState('');
  const [commentStepId, setCommentStepId] = useState<string>('');
  const [posting, setPosting] = useState(false);

  useEffect(() => {
    let canceled = false;
    let pollTimer: number | undefined;
    let activeController: AbortController | null = null;
    let pollFailures = 0;

    effectGenerationRef.current += 1;
    commentAbortRef.current?.abort();
    commentAbortRef.current = null;

    setMeta(null);
    setManifest(null);
    setLightboxSrc(null);
    setError(null);
    setCommentError(null);
    setCommentBody('');
    setCommentStepId('');
    setPosting(false);
    setLoading(true);

    async function load(isPoll = false) {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      if (!isPoll) {
        setLoading(true);
        setError(null);
        setCommentError(null);
      }
      try {
        const res = await fetch(`${apiBase}/api/v1/guides/${encodeURIComponent(guideId)}`, {
          signal: controller.signal,
        });
        if (canceled || controller.signal.aborted) return;
        if (!res.ok) {
          throw new GuideHttpError(
            res.status === 404 ? 'Guide not found.' : `Failed to load guide (${res.status}).`,
            res.status
          );
        }
        const data = (await res.json()) as PublicGuideMeta;
        if (canceled || controller.signal.aborted) return;

        if (data.status === 'uploading') {
          pollFailures = 0;
          setMeta(data);
          setManifest(null);
          setError(null);
          pollTimer = window.setTimeout(() => {
            void load(true);
          }, getUploadPollDelayMs(0));
          return;
        }

        if (data.status === 'active' && data.manifestUrl) {
          const mRes = await fetch(data.manifestUrl, { signal: controller.signal });
          if (canceled || controller.signal.aborted) return;
          if (!mRes.ok) {
            throw new GuideHttpError(`Failed to load guide content (${mRes.status}).`, mRes.status);
          }
          const mJson: unknown = await mRes.json();
          if (canceled || controller.signal.aborted) return;
          const parsed = GuideDocumentSchema.safeParse(mJson);
          if (!parsed.success) {
            throw new GuideHttpError('Guide content could not be read.', 422);
          }
          setMeta(data);
          setManifest(parsed.data);
          setError(null);
          return;
        }

        setMeta(data);
        setManifest(null);
        setError(null);
      } catch (err) {
        if (canceled || controller.signal.aborted || isAbortError(err)) return;
        const status = err instanceof GuideHttpError ? err.status : null;
        if (isPoll && shouldRetryUploadPoll(status, pollFailures)) {
          pollFailures += 1;
          pollTimer = window.setTimeout(() => {
            void load(true);
          }, getUploadPollDelayMs(pollFailures));
          return;
        }
        setError(resolveUploadPollErrorMessage(err, isPoll, pollFailures));
      } finally {
        if (!canceled && !controller.signal.aborted && !isPoll) setLoading(false);
      }
    }
    void load(false);
    return () => {
      canceled = true;
      effectGenerationRef.current += 1;
      commentAbortRef.current?.abort();
      commentAbortRef.current = null;
      activeController?.abort();
      if (pollTimer !== undefined) {
        window.clearTimeout(pollTimer);
      }
    };
  }, [apiBase, guideId, guideKey, reloadNonce]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const title = manifest?.title ?? meta?.title;
    if (!title) return;
    const prevTitle = document.title;
    document.title = formatGuideDocumentTitle(title);
    return () => {
      document.title = prevTitle;
    };
  }, [manifest?.title, meta?.title]);

  useEffect(() => {
    const dialog = lightboxRef.current;
    if (!dialog) return;

    if (lightboxSrc) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }

    if (typeof HTMLDialogElement === 'undefined' || 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }

    // Safari fallback for closedby="any" light dismiss (require press and release outside box)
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
  }, [lightboxSrc]);

  async function handlePostComment(evt: FormEvent) {
    evt.preventDefault();
    const cleanName = authorName.trim();
    const cleanBody = commentBody.trim();
    if (!cleanName || !cleanBody || !meta) return;

    safeSetStorage(VIEWER_NAME_KEY, cleanName);
    const requestGen = effectGenerationRef.current;
    commentAbortRef.current?.abort();
    const controller = new AbortController();
    commentAbortRef.current = controller;

    setPosting(true);
    setCommentError(null);
    try {
      const res = await fetch(`${apiBase}/api/v1/guides/${encodeURIComponent(guideId)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authorName: cleanName,
          body: cleanBody,
          stepId: commentStepId.trim() || undefined,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || effectGenerationRef.current !== requestGen) return;
      if (!res.ok) {
        const errPayload: unknown = await res.json().catch(() => null);
        throw new Error(parseCommentErrorMessage(errPayload));
      }
      const created = (await res.json()) as PublicGuideComment;
      if (controller.signal.aborted || effectGenerationRef.current !== requestGen) return;
      setMeta((prev) =>
        prev && prev.id === created.guideId
          ? { ...prev, comments: [...prev.comments, created] }
          : prev
      );
      setCommentBody('');
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err) || effectGenerationRef.current !== requestGen) {
        return;
      }
      setCommentError(err instanceof Error ? err.message : 'Could not post comment.');
    } finally {
      if (commentAbortRef.current === controller) {
        commentAbortRef.current = null;
      }
      if (effectGenerationRef.current === requestGen) {
        setPosting(false);
      }
    }
  }

  let stepNum = 0;
  let firstImgRendered = false;
  const visibleStepRefs: string[] = [];
  if (manifest) {
    let refCounter = 0;
    for (const step of manifest.steps) {
      if (step.hiddenAsLowConfidence || step.kind === 'heading') continue;
      refCounter += 1;
      visibleStepRefs.push(`step-${refCounter}`);
    }
  }

  return (
    <div style={{ maxWidth: 820, margin: '0 auto', padding: '28px 20px 64px' }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 24,
          paddingBottom: 14,
          borderBottom: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <YarnIcon size={24} />
          <span style={{ fontWeight: 700, fontSize: 16 }}>Yarn Guide</span>
        </div>
        {meta?.expiresAt && meta.status === 'active' && (
          <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            Expires {new Date(meta.expiresAt).toLocaleDateString()}
          </span>
        )}
      </header>

      <main>
        {loading && (
          <div style={{ padding: '48px 0', textAlign: 'center', color: 'var(--ink-muted)' }}>
            Loading guide…
          </div>
        )}

        {!loading && error && (
          <div
            role="alert"
            style={{
              padding: 16,
              borderRadius: 10,
              background: 'var(--danger-soft)',
              border: '1px solid var(--danger-border)',
              color: 'var(--danger)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setReloadNonce((n) => n + 1);
              }}
              style={{
                padding: '6px 12px',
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
          </div>
        )}

        {!loading && !error && meta?.status === 'uploading' && (
          <div
            role="status"
            style={{
              padding: 20,
              borderRadius: 10,
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              color: 'var(--ink-secondary)',
            }}
          >
            <h1 style={{ margin: '0 0 8px', fontSize: 20, color: 'var(--ink)' }}>{meta.title}</h1>
            <p style={{ margin: 0 }}>
              The creator is finishing uploading this guide. Steps will appear automatically as soon
              as it is ready…
            </p>
          </div>
        )}

        {!loading && !error && meta?.status === 'expired' && (
          <div
            style={{
              padding: 20,
              borderRadius: 10,
              background: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            This free-tier guide has expired.
          </div>
        )}

        {!loading && !error && meta && meta.status === 'active' && (
          <>
            <section style={{ marginBottom: 24 }}>
              <h1 style={{ margin: '0 0 8px', fontSize: 28, letterSpacing: '-0.02em' }}>
                {manifest?.title ?? meta.title}
              </h1>
              {(manifest?.summary || meta.summary) && (
                <p style={{ margin: 0, color: 'var(--ink-secondary)', fontSize: 15 }}>
                  {manifest?.summary || meta.summary}
                </p>
              )}
            </section>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {(manifest?.steps ?? [])
                .filter((s) => !s.hiddenAsLowConfidence)
                .map((step) => {
                  if (step.kind === 'heading') {
                    return (
                      <h2
                        key={step.id}
                        style={{ margin: '16px 0 4px', fontSize: 19, letterSpacing: '-0.01em' }}
                      >
                        {step.instruction}
                      </h2>
                    );
                  }
                  stepNum += 1;
                  const currentNum = stepNum;
                  const safeUrl = sanitizeSafeUrl(step.url);
                  const imgUrl = step.screenshot?.remoteUrl;
                  const isLcpCandidate = Boolean(imgUrl && !firstImgRendered);
                  if (imgUrl && !firstImgRendered) {
                    firstImgRendered = true;
                  }
                  return (
                    <article
                      key={step.id}
                      id={`step-${currentNum}`}
                      style={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        borderRadius: 12,
                        padding: 18,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                        <a
                          href={`#step-${currentNum}`}
                          aria-label={`Link to step ${currentNum}`}
                          style={{
                            flex: '0 0 28px',
                            height: 28,
                            borderRadius: '50%',
                            background: 'var(--accent-soft)',
                            border: '1px solid var(--accent-border)',
                            color: 'var(--accent)',
                            fontWeight: 700,
                            fontSize: 13,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            textDecoration: 'none',
                          }}
                        >
                          {currentNum}
                        </a>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 16, fontWeight: 500 }}>
                            {step.instruction.split(/(\*\*[^*\n]+\*\*)/g).map((part, i) =>
                              part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
                                <strong key={i}>{part.slice(2, -2)}</strong>
                              ) : (
                                <span key={i}>{part}</span>
                              )
                            )}
                          </div>
                          {(step.appName || safeUrl) && (
                            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                              {step.appName}
                              {step.appName && safeUrl ? ' · ' : ''}
                              {safeUrl && (
                                <a
                                  href={safeUrl}
                                  rel="noopener noreferrer"
                                  style={{ color: 'var(--accent)' }}
                                >
                                  {safeUrl}
                                </a>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {imgUrl && step.screenshot && (
                        <button
                          type="button"
                          onClick={() => setLightboxSrc(imgUrl)}
                          aria-label={`Zoom step ${currentNum} screenshot`}
                          style={{
                            display: 'block',
                            width: '100%',
                            marginTop: 12,
                            padding: 0,
                            border: '1px solid var(--border)',
                            borderRadius: 8,
                            overflow: 'hidden',
                            background: 'transparent',
                            cursor: 'zoom-in',
                          }}
                        >
                          <img
                            src={imgUrl}
                            alt={`Step ${currentNum}`}
                            width={step.screenshot.width}
                            height={step.screenshot.height}
                            decoding="async"
                            {...(isLcpCandidate
                              ? { fetchPriority: 'high' as const }
                              : { loading: 'lazy' as const })}
                            style={{ display: 'block', width: '100%', height: 'auto' }}
                          />
                        </button>
                      )}

                      {step.note && (
                        <div
                          style={{
                            marginTop: 12,
                            padding: '10px 12px',
                            borderRadius: 8,
                            background: 'var(--accent-soft)',
                            border: '1px solid var(--accent-border)',
                            fontSize: 14,
                          }}
                        >
                          {step.note}
                        </div>
                      )}

                      {step.expectedResult && (
                        <div
                          style={{
                            marginTop: 10,
                            padding: '8px 12px',
                            borderRadius: 8,
                            background: 'var(--success-soft)',
                            color: 'var(--success)',
                            fontSize: 13,
                          }}
                        >
                          <strong>Expected result:</strong> {step.expectedResult}
                        </div>
                      )}
                    </article>
                  );
                })}
            </div>

            <section
              style={{
                marginTop: 32,
                padding: 20,
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                borderRadius: 12,
              }}
            >
              <h2 style={{ margin: '0 0 12px', fontSize: 16 }}>
                Comments ({meta.comments.length})
              </h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 16 }}>
                {meta.comments.length === 0 ? (
                  <div style={{ color: 'var(--ink-muted)', fontSize: 13 }}>
                    No comments yet. Ask a question or suggest an update.
                  </div>
                ) : (
                  meta.comments.map((c) => (
                    <div
                      key={c.id}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        background: 'var(--bg-subtle)',
                        fontSize: 13,
                      }}
                    >
                      <div style={{ fontWeight: 600 }}>
                        {c.authorName}
                        {c.stepId && (
                          <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>
                            {' '}· on {c.stepId}
                          </span>
                        )}
                      </div>
                      <div style={{ marginTop: 2 }}>{c.body}</div>
                    </div>
                  ))
                )}
              </div>

              <form
                onSubmit={(e) => void handlePostComment(e)}
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <label htmlFor={authorInputId} className="visually-hidden">
                    Your name
                  </label>
                  <input
                    id={authorInputId}
                    type="text"
                    autoComplete="name"
                    placeholder="Your name"
                    value={authorName}
                    onChange={(e) => setAuthorName(e.target.value)}
                    required
                    style={{
                      flex: 1,
                      minWidth: 160,
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-canvas)',
                      color: 'var(--ink)',
                    }}
                  />
                  <label htmlFor={stepInputId} className="visually-hidden">
                    Step reference (optional)
                  </label>
                  <input
                    id={stepInputId}
                    type="text"
                    list={stepListId}
                    placeholder="Step ref (optional)"
                    value={commentStepId}
                    onChange={(e) => setCommentStepId(e.target.value)}
                    style={{
                      width: 150,
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-canvas)',
                      color: 'var(--ink)',
                    }}
                  />
                  <datalist id={stepListId}>
                    {visibleStepRefs.map((ref) => (
                      <option key={ref} value={ref} />
                    ))}
                  </datalist>
                </div>
                <label htmlFor={commentBodyId} className="visually-hidden">
                  Comment
                </label>
                <textarea
                  id={commentBodyId}
                  placeholder="Write a comment…"
                  rows={2}
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  required
                  style={{
                    padding: '8px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-canvas)',
                    color: 'var(--ink)',
                    fontFamily: 'inherit',
                  }}
                />
                {commentError && (
                  <div
                    role="alert"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      background: 'var(--danger-soft)',
                      border: '1px solid var(--danger-border)',
                      color: 'var(--danger)',
                      fontSize: 13,
                    }}
                  >
                    {commentError}
                  </div>
                )}
                <div>
                  <button
                    type="submit"
                    disabled={posting}
                    style={{
                      padding: '7px 14px',
                      borderRadius: 7,
                      border: 'none',
                      background: 'var(--ink)',
                      color: 'var(--bg-surface)',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {posting ? 'Posting…' : 'Post comment'}
                  </button>
                </div>
              </form>
            </section>
          </>
        )}
      </main>

      <dialog
        ref={lightboxRef}
        className="yarn-dialog"
        aria-label="Screenshot preview"
        onClose={() => setLightboxSrc(null)}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        {lightboxSrc && (
          <div
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 12,
            }}
          >
            <button
              type="button"
              autoFocus
              aria-label="Close screenshot preview"
              onClick={() => lightboxRef.current?.close()}
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                width: 40,
                height: 40,
                borderRadius: '50%',
                border: '1px solid rgba(255,255,255,0.35)',
                background: 'rgba(0,0,0,0.75)',
                color: '#fff',
                fontSize: 22,
                lineHeight: 1,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              ×
            </button>
            <img
              src={lightboxSrc}
              alt="Zoomed step screenshot"
              style={{
                maxWidth: '88vw',
                maxHeight: '86vh',
                borderRadius: 10,
                display: 'block',
              }}
            />
          </div>
        )}
      </dialog>
    </div>
  );
}
