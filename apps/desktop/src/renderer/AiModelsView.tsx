import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AiModelDownloadProgress,
  AiModelStatus,
  AiRuntimeStatus,
} from '@yarn/shared';

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function isAbortLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || /\b(AbortError|aborted|canceled|cancelled)\b/i.test(err.message);
}

export function AiModelsView() {
  const api = window.yarn;
  const [models, setModels] = useState<AiModelStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [runtimes, setRuntimes] = useState<AiRuntimeStatus | null>(null);
  const [progressById, setProgressById] = useState<Record<string, AiModelDownloadProgress>>({});
  const [startingIds, setStartingIds] = useState<Set<string>>(new Set());
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    if (!api) return;
    try {
      const [list, rt] = await Promise.all([api.listAiModels(), api.probeAiRuntimes()]);
      setModels(list);
      setRuntimes(rt);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void refresh();
    const unsub = api.onAiModelProgress((evt) => {
      setProgressById((prev) => ({ ...prev, [evt.modelId]: evt }));
      if (evt.stage === 'done' || evt.stage === 'canceled' || evt.stage === 'error') {
        void refresh();
      }
    });
    return () => {
      unsub();
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, [api, refresh]);

  async function handleDownload(modelId: string) {
    if (!api || startingIds.has(modelId)) return;
    setError(null);
    setStartingIds((prev) => new Set(prev).add(modelId));
    try {
      await api.downloadAiModel(modelId);
      await refresh();
    } catch (err) {
      if (!isAbortLikeError(err)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setStartingIds((prev) => {
        const next = new Set(prev);
        next.delete(modelId);
        return next;
      });
    }
  }

  async function handleUninstall(modelId: string) {
    if (!api) return;
    setConfirmUninstallId(null);
    setError(null);
    try {
      await api.uninstallAiModel(modelId);
      setProgressById((prev) => {
        const next = { ...prev };
        delete next[modelId];
        return next;
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section
        style={{
          background: 'var(--success-soft)',
          border: '1px solid var(--success-border)',
          borderRadius: 12,
          padding: 16,
        }}
      >
        <h2 style={{ margin: '0 0 6px', fontSize: 17, color: 'var(--success)' }}>
          On-Device AI Models (100% Free &amp; Open Weights)
        </h2>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
          All AI features are optional downloads and run completely locally on your machine with
          zero cloud AI fees. Once downloaded, transcription, edit-by-transcript, filler/pause
          removal, audio cleanup, and auto-titling work fully offline.
        </p>

        {runtimes && (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12, fontSize: 12 }}>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                background: runtimes.whisperCliAvailable ? 'var(--bg-surface)' : 'var(--accent-soft)',
                border: `1px solid ${runtimes.whisperCliAvailable ? 'var(--success-border)' : 'var(--accent-border)'}`,
                color: runtimes.whisperCliAvailable ? 'var(--success)' : 'var(--accent)',
                fontWeight: 500,
              }}
            >
              whisper.cpp: {runtimes.whisperCliAvailable ? 'Ready' : 'Sidecar not found'}
            </span>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                background: runtimes.ffmpegRnnoiseAvailable ? 'var(--bg-surface)' : 'var(--accent-soft)',
                border: `1px solid ${runtimes.ffmpegRnnoiseAvailable ? 'var(--success-border)' : 'var(--accent-border)'}`,
                color: runtimes.ffmpegRnnoiseAvailable ? 'var(--success)' : 'var(--accent)',
                fontWeight: 500,
              }}
            >
              FFmpeg RNNoise (arnndn): {runtimes.ffmpegRnnoiseAvailable ? 'Ready' : 'Basic loudnorm fallback'}
            </span>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                background: runtimes.llamaCliAvailable ? 'var(--bg-surface)' : 'var(--bg-chrome)',
                border: `1px solid ${runtimes.llamaCliAvailable ? 'var(--success-border)' : 'var(--border)'}`,
                color: runtimes.llamaCliAvailable ? 'var(--success)' : 'var(--ink-secondary)',
                fontWeight: 500,
              }}
            >
              llama.cpp (Auto Title): {runtimes.llamaCliAvailable ? 'Ready' : 'Using instant extractive fallback'}
            </span>
          </div>
        )}
      </section>

      {error && (
        <div
          role="alert"
          style={{
            background: 'var(--danger-soft)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger)',
            padding: '10px 14px',
            borderRadius: 8,
            fontSize: 13,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>{error}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
            style={{ border: 'none', background: 'transparent', color: 'var(--danger)', cursor: 'pointer', fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {loading ? (
        <div className="yarn-panel" style={{ fontSize: 13, color: 'var(--ink-muted)' }}>
          Checking installed local AI models…
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {models.map((m) => {
            const prog = progressById[m.id];
            const downloading =
              startingIds.has(m.id) ||
              (prog !== undefined && (prog.stage === 'downloading' || prog.stage === 'verifying'));

            return (
              <article
                key={m.id}
                className="yarn-panel"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 15 }}>{m.name}</strong>
                      <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'var(--bg-chrome)', color: 'var(--ink-secondary)' }}>
                        {m.license}
                      </span>
                      <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                        {formatMb(m.installedInfo?.sizeBytes ?? m.approxSizeBytes)}
                      </span>
                      {m.installed && (
                        <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'var(--success-soft)', color: 'var(--success)', fontWeight: 600 }}>
                          Installed (Offline Ready)
                        </span>
                      )}
                    </div>
                    <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--ink-secondary)' }}>{m.description}</p>
                    {m.installedInfo && (
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 4 }}>
                        SHA-256: <code>{m.installedInfo.sha256.slice(0, 16)}…</code>
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                    {downloading ? (
                      <button
                        type="button"
                        onClick={() => void api?.cancelAiModelDownload(m.id)}
                        style={{
                          padding: '6px 12px',
                          borderRadius: 8,
                          border: '1px solid var(--danger-border)',
                          background: 'var(--bg-surface)',
                          color: 'var(--danger)',
                          cursor: 'pointer',
                          fontSize: 13,
                        }}
                      >
                        Cancel
                      </button>
                    ) : m.installed ? (
                      confirmUninstallId === m.id ? (
                        <button
                          type="button"
                          onClick={() => void handleUninstall(m.id)}
                          style={{
                            padding: '6px 12px',
                            borderRadius: 8,
                            border: 'none',
                            background: 'var(--danger-solid)',
                            color: '#FFFFFF',
                            fontWeight: 600,
                            cursor: 'pointer',
                            fontSize: 13,
                          }}
                        >
                          Confirm Uninstall
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmUninstallId(m.id);
                            if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
                            confirmTimerRef.current = window.setTimeout(() => setConfirmUninstallId(null), 4000);
                          }}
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
                          Uninstall
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        disabled={startingIds.has(m.id)}
                        onClick={() => void handleDownload(m.id)}
                        style={{
                          padding: '6px 14px',
                          borderRadius: 8,
                          border: 'none',
                          background: 'var(--ink)',
                          color: 'var(--bg-surface)',
                          fontWeight: 600,
                          cursor: 'pointer',
                          fontSize: 13,
                        }}
                      >
                        Download ({formatMb(m.approxSizeBytes)})
                      </button>
                    )}
                  </div>
                </div>

                {downloading && prog && (
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--accent)' }}>
                      <span>{prog.message ?? (prog.stage === 'verifying' ? 'Verifying SHA-256…' : 'Downloading…')}</span>
                      <span>{prog.percent}%</span>
                    </div>
                    <div style={{ height: 6, background: 'var(--accent-soft)', borderRadius: 999, marginTop: 4, overflow: 'hidden' }}>
                      <div style={{ width: `${prog.percent}%`, height: '100%', background: 'var(--accent-solid)' }} />
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
