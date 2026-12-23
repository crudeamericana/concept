import { useEffect, useState, type FormEvent } from 'react';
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

export function GuideViewer({ guideId, apiBase }: GuideViewerProps) {
  const [meta, setMeta] = useState<PublicGuideMeta | null>(null);
  const [manifest, setManifest] = useState<GuideDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const [authorName, setAuthorName] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [commentStepId, setCommentStepId] = useState<string>('');
  const [posting, setPosting] = useState(false);

  useEffect(() => {
    let canceled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`${apiBase}/api/v1/guides/${encodeURIComponent(guideId)}`);
        if (!res.ok) {
          throw new Error(res.status === 404 ? 'Guide not found.' : `Failed to load guide (${res.status}).`);
        }
        const data = (await res.json()) as PublicGuideMeta;
        if (canceled) return;
        setMeta(data);

        if (data.status === 'active' && data.manifestUrl) {
          const mRes = await fetch(data.manifestUrl);
          if (mRes.ok) {
            const parsed = GuideDocumentSchema.safeParse(await mRes.json());
            if (parsed.success && !canceled) {
              setManifest(parsed.data);
            }
          }
        }
      } catch (err) {
        if (!canceled) {
          setError(err instanceof Error ? err.message : 'Unable to load guide.');
        }
      } finally {
        if (!canceled) setLoading(false);
      }
    }
    void load();
    return () => {
      canceled = true;
    };
  }, [apiBase, guideId]);

  async function handlePostComment(evt: FormEvent) {
    evt.preventDefault();
    if (!authorName.trim() || !commentBody.trim() || !meta) return;
    setPosting(true);
    try {
      const res = await fetch(`${apiBase}/api/v1/guides/${encodeURIComponent(guideId)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          authorName: authorName.trim(),
          body: commentBody.trim(),
          stepId: commentStepId || undefined,
        }),
      });
      if (!res.ok) {
        throw new Error('Could not post comment.');
      }
      const created = (await res.json()) as PublicGuideComment;
      setMeta((prev) => (prev ? { ...prev, comments: [...prev.comments, created] } : prev));
      setCommentBody('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post comment.');
    } finally {
      setPosting(false);
    }
  }

  let stepNum = 0;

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
          }}
        >
          {error}
        </div>
      )}

      {!loading && meta?.status === 'expired' && (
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

      {!loading && meta && meta.status === 'active' && (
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

                    {imgUrl && (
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
                          loading="lazy"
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
                <input
                  type="text"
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
                <input
                  type="text"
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
              </div>
              <textarea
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

      {lightboxSrc && (
        <div
          role="dialog"
          aria-label="Screenshot preview"
          onClick={() => setLightboxSrc(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.82)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            zIndex: 1000,
            cursor: 'zoom-out',
          }}
        >
          <img
            src={lightboxSrc}
            alt="Zoomed step screenshot"
            style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 10 }}
          />
        </div>
      )}
    </div>
  );
}
