import { useCallback, useEffect, useState } from 'react';
import type {
  AiModelDownloadProgress,
  AiModelStatus,
  AiRuntimeStatus,
} from '@yarn/shared';

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

export function AiModelsView() {
  const api = window.yarn;
  const [models, setModels] = useState<AiModelStatus[]>([]);
  const [runtimes, setRuntimes] = useState<AiRuntimeStatus | null>(null);
  const [progressById, setProgressById] = useState<Record<string, AiModelDownloadProgress>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!api) return;
    const [list, rt] = await Promise.all([api.listAiModels(), api.probeAiRuntimes()]);
    setModels(list);
    setRuntimes(rt);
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
    return () => unsub();
  }, [api, refresh]);

  async function handleDownload(modelId: string) {
    if (!api) return;
    setError(null);
    try {
      await api.downloadAiModel(modelId);
      await refresh();
    } catch (err) {
      if (err instanceof Error && err.name !== 'AbortError') {
        setError(err.message);
      }
    }
  }

  async function handleUninstall(modelId: string) {
    if (!api) return;
    setError(null);
    await api.uninstallAiModel(modelId);
    setProgressById((prev) => {
      const next = { ...prev };
      delete next[modelId];
      return next;
    });
    await refresh();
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
                background: runtimes.whisperCliAvailable ? '#dcfce7' : '#fef3c7',
                color: runtimes.whisperCliAvailable ? '#166534' : '#92400e',
              }}
            >
              whisper.cpp: {runtimes.whisperCliAvailable ? 'Ready' : 'Sidecar not found'}
            </span>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                background: runtimes.ffmpegRnnoiseAvailable ? '#dcfce7' : '#fef3c7',
                color: runtimes.ffmpegRnnoiseAvailable ? '#166534' : '#92400e',
              }}
            >
              FFmpeg RNNoise (arnndn): {runtimes.ffmpegRnnoiseAvailable ? 'Ready' : 'Basic loudnorm fallback'}
            </span>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                background: runtimes.llamaCliAvailable ? '#dcfce7' : '#f3f4f6',
                color: runtimes.llamaCliAvailable ? '#166534' : '#4b5563',
              }}
            >
              llama.cpp (Auto Title): {runtimes.llamaCliAvailable ? 'Ready' : 'Using instant extractive fallback'}
            </span>
          </div>
        )}
      </section>

      {error && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            padding: '10px 14px',
            borderRadius: 8,
            fontSize: 13,
          }}
        >
          {error}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {models.map((m) => {
          const prog = progressById[m.id];
          const downloading = prog && (prog.stage === 'downloading' || prog.stage === 'verifying');

          return (
            <article
              key={m.id}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 12,
                padding: 16,
                background: 'var(--bg-surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 15 }}>{m.name}</strong>
                    <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: 'var(--bg-chrome)', color: '#374151' }}>
                      {m.license}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                      {formatMb(m.installedInfo?.sizeBytes ?? m.approxSizeBytes)}
                    </span>
                    {m.installed && (
                      <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 999, background: '#dcfce7', color: 'var(--success)', fontWeight: 600 }}>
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
                        border: '1px solid #fecaca',
                        background: 'var(--bg-surface)',
                        color: '#dc2626',
                        cursor: 'pointer',
                        fontSize: 13,
                      }}
                    >
                      Cancel
                    </button>
                  ) : m.installed ? (
                    <button
                      type="button"
                      onClick={() => void handleUninstall(m.id)}
                      style={{
                        padding: '6px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--border-strong)',
                        background: 'var(--bg-surface)',
                        color: '#374151',
                        cursor: 'pointer',
                        fontSize: 13,
                      }}
                    >
                      Uninstall
                    </button>
                  ) : (
                    <button
                      type="button"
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

              {downloading && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#0369a1' }}>
                    <span>{prog.message ?? (prog.stage === 'verifying' ? 'Verifying SHA-256…' : 'Downloading…')}</span>
                    <span>{prog.percent}%</span>
                  </div>
                  <div style={{ height: 6, background: '#e0f2fe', borderRadius: 999, marginTop: 4, overflow: 'hidden' }}>
                    <div style={{ width: `${prog.percent}%`, height: '100%', background: '#0284c7' }} />
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
