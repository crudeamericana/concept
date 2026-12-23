import { useCallback, useEffect, useState } from 'react';
import {
  computeLibraryStatusBadge,
  type GuideCaptureState,
  type GuideDocument,
  type GuidePermissionStatus,
  type LocalGuideSummary,
} from '@yarn/shared';

interface GuidesViewProps {
  onOpenGuide: (doc: GuideDocument) => void;
  onGuideListChanged?: (count: number) => void;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function GuidesView({ onOpenGuide, onGuideListChanged }: GuidesViewProps) {
  const api = window.yarn!.guides;
  const [guides, setGuides] = useState<LocalGuideSummary[]>([]);
  const [search, setSearch] = useState('');
  const [permissions, setPermissions] = useState<GuidePermissionStatus | null>(null);
  const [capture, setCapture] = useState<GuideCaptureState | null>(null);
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadGuides = useCallback(
    async (query?: string) => {
      try {
        const list = await api.list(query);
        setGuides(list);
        if (!query?.trim()) {
          onGuideListChanged?.(list.length);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load guides.');
      }
    },
    [api, onGuideListChanged]
  );

  useEffect(() => {
    void loadGuides();
    void api.getPermissions().then(setPermissions).catch(() => null);
    void api.getCaptureState().then(setCapture).catch(() => null);

    const unsub = api.onCaptureStateChanged((state) => {
      setCapture(state);
    });
    return () => unsub();
  }, [api, loadGuides]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadGuides(search);
    }, search.trim() ? 150 : 0);
    return () => window.clearTimeout(timer);
  }, [loadGuides, search]);

  // Tick elapsed timer while recording
  useEffect(() => {
    if (capture?.phase !== 'recording') return;
    const interval = window.setInterval(() => {
      void api.getCaptureState().then(setCapture).catch(() => null);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [api, capture?.phase]);

  // Auto-disarm delete confirmation after 4s
  useEffect(() => {
    if (!armedDeleteId) return;
    const t = window.setTimeout(() => setArmedDeleteId(null), 4000);
    return () => window.clearTimeout(t);
  }, [armedDeleteId]);

  async function handleStartCapture() {
    setError(null);
    setBusy(true);
    try {
      const next = await api.startCapture({ mode: 'window', autoRedact: true });
      setCapture(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Guide capture.');
    } finally {
      setBusy(false);
    }
  }

  async function handleStopCapture() {
    setError(null);
    setBusy(true);
    try {
      const doc = await api.stopCapture();
      await loadGuides(search);
      if (doc) {
        onOpenGuide(doc);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not stop Guide capture.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateBlank() {
    setError(null);
    setBusy(true);
    try {
      const doc = await api.createBlank('Untitled Guide');
      await loadGuides(search);
      onOpenGuide(doc);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create guide.');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpen(id: string) {
    setError(null);
    try {
      const doc = await api.get(id);
      if (doc) {
        onOpenGuide(doc);
      } else {
        setError('Guide file not found on disk.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open guide.');
    }
  }

  async function handleDelete(id: string) {
    if (armedDeleteId !== id) {
      setArmedDeleteId(id);
      return;
    }
    setArmedDeleteId(null);
    try {
      await api.delete(id);
      await loadGuides(search);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete guide.');
    }
  }

  const isCapturing = capture?.phase === 'recording' || capture?.phase === 'paused';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="yarn-card" style={{ padding: 20 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
            flexWrap: 'wrap',
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: 18, letterSpacing: '-0.015em' }}>
              Guide Mode
            </h2>
            <p style={{ margin: '4px 0 0', color: 'var(--ink-secondary)', fontSize: 13 }}>
              Turn clicks into an editable step-by-step SOP — locally, offline, and watermark-free.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {!isCapturing ? (
              <>
                <button
                  type="button"
                  className="yarn-btn yarn-btn-primary"
                  disabled={busy}
                  onClick={() => void handleStartCapture()}
                >
                  Record Guide
                </button>
                <button
                  type="button"
                  className="yarn-btn"
                  disabled={busy}
                  onClick={() => void handleCreateBlank()}
                >
                  New blank guide
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="yarn-btn"
                  disabled={busy}
                  onClick={() => void api.addManualStep()}
                >
                  + Step
                </button>
                <button
                  type="button"
                  className="yarn-btn"
                  disabled={busy}
                  onClick={() =>
                    void (capture?.phase === 'paused' ? api.resumeCapture() : api.pauseCapture())
                  }
                >
                  {capture?.phase === 'paused' ? 'Resume' : 'Pause'}
                </button>
                <button
                  type="button"
                  className="yarn-btn yarn-btn-danger"
                  disabled={busy}
                  onClick={() => void handleStopCapture()}
                >
                  Stop &amp; Edit
                </button>
              </>
            )}
          </div>
        </div>

        {isCapturing && capture && (
          <div
            role="status"
            style={{
              marginTop: 14,
              padding: '10px 14px',
              borderRadius: 8,
              background: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              fontSize: 13,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                aria-hidden="true"
                style={{
                  width: 9,
                  height: 9,
                  borderRadius: '50%',
                  background: capture.phase === 'paused' ? 'var(--accent-solid)' : 'var(--danger-solid)',
                }}
              />
              <strong>
                {capture.phase === 'paused' ? 'Paused' : 'Recording guide'} ·{' '}
                {formatElapsed(capture.elapsedMs)}
              </strong>
              <span style={{ color: 'var(--ink-secondary)' }}>
                {capture.stepCount} step{capture.stepCount === 1 ? '' : 's'}
              </span>
            </div>
            {capture.helperMode === 'mock' && (
              <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                Manual step mode (native helper not installed)
              </span>
            )}
          </div>
        )}

        {permissions && permissions.helperMode === 'native' && !permissions.ready && (
          <div
            style={{
              marginTop: 14,
              padding: 12,
              borderRadius: 8,
              background: 'var(--bg-subtle)',
              border: '1px solid var(--border)',
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 6 }}>
              Permissions needed for automatic click capture
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {(['screen', 'accessibility'] as const).map((kind) => {
                const ok = permissions[kind] === 'granted';
                return (
                  <div
                    key={kind}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <span>
                      {ok ? '✓' : '○'}{' '}
                      {kind === 'screen' ? 'Screen Recording' : 'Accessibility'}
                    </span>
                    {!ok && (
                      <button
                        type="button"
                        className="yarn-btn"
                        onClick={() => void api.openPermissionSettings(kind)}
                      >
                        Open Settings
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <div
            role="alert"
            style={{
              marginTop: 12,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'var(--danger-soft)',
              border: '1px solid var(--danger-border)',
              color: 'var(--danger)',
              fontSize: 13,
            }}
          >
            {error}
          </div>
        )}
      </section>

      <section className="yarn-card" style={{ padding: 20 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 14,
            flexWrap: 'wrap',
          }}
        >
          <h3 style={{ margin: 0, fontSize: 15 }}>Saved guides ({guides.length})</h3>
          <input
            type="search"
            aria-label="Search guides"
            placeholder="Search guides…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              color: 'var(--ink)',
              fontSize: 13,
              minWidth: 200,
            }}
          />
        </div>

        {guides.length === 0 ? (
          <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
            {search.trim()
              ? 'No guides match your search.'
              : 'No guides yet. Click Record Guide or start a New blank guide.'}
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
              gap: 12,
            }}
          >
            {guides.map((g) => (
              <article
                key={g.id}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  background: 'var(--bg-surface)',
                  overflow: 'hidden',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <button
                  type="button"
                  aria-label={`Open ${g.title}`}
                  onClick={() => void handleOpen(g.id)}
                  style={{
                    border: 'none',
                    padding: 0,
                    background: 'var(--bg-subtle)',
                    height: 128,
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    overflow: 'hidden',
                  }}
                >
                  {g.thumbnailPath ? (
                    <img
                      src={window.yarn!.toMediaUrl(g.thumbnailPath)}
                      alt=""
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                  ) : (
                    <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                      {g.stepCount} step{g.stepCount === 1 ? '' : 's'}
                    </span>
                  )}
                </button>
                <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--ink)' }}>
                    {g.title}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    {g.stepCount} step{g.stepCount === 1 ? '' : 's'}
                    {g.redactionCount > 0
                      ? ` · ${g.redactionCount} redaction${g.redactionCount === 1 ? '' : 's'}`
                      : ''}
                    {' · '}
                    {computeLibraryStatusBadge(g.share).label}
                  </div>
                  <div style={{ marginTop: 'auto', paddingTop: 6, display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="yarn-btn"
                      style={{ flex: 1 }}
                      onClick={() => void handleOpen(g.id)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className={armedDeleteId === g.id ? 'yarn-btn yarn-btn-danger' : 'yarn-btn'}
                      onClick={() => void handleDelete(g.id)}
                    >
                      {armedDeleteId === g.id ? 'Confirm?' : 'Delete'}
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
