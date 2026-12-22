import { useEffect, useRef, useState } from 'react';
import {
  PLAYBACK_SPEEDS,
  computeLibraryStatusBadge,
  type LocalRecording,
  type PlaybackSpeed,
  type RecoverableSession,
  type ShareProgressEvent,
  type StorageTier,
} from '@yarn/shared';

interface LibraryViewProps {
  recordings: LocalRecording[];
  recoverable: RecoverableSession[];
  selectedId: string | null;
  search: string;
  shareProgress: Record<string, ShareProgressEvent>;
  byoConfigured: boolean;
  paidActive: boolean;
  onSearchChange: (value: string) => void;
  onSelect: (id: string | null) => void;
  onEdit: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onReveal: (id: string) => Promise<void>;
  onShare: (
    id: string,
    tier: StorageTier
  ) => Promise<{ shareUrl: string; qrSvg: string; title: string } | null>;
  onUnpublish: (id: string) => Promise<void>;
  onRecover: (sessionId: string) => Promise<void>;
  onDiscardRecoverable: (sessionId: string) => Promise<void>;
  onOpenStoragePlan: () => void;
  onNewRecording: () => void;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function badgeColors(kind: ReturnType<typeof computeLibraryStatusBadge>['kind']): {
  bg: string;
  fg: string;
} {
  switch (kind) {
    case 'paid':
      return { bg: 'var(--accent-soft)', fg: 'var(--accent)' };
    case 'byo':
      return { bg: 'var(--success-soft)', fg: 'var(--success)' };
    case 'free_hosted':
      return { bg: 'var(--bg-chrome)', fg: 'var(--ink)' };
    case 'expiring_soon':
      return { bg: 'var(--accent-soft)', fg: 'var(--accent)' };
    case 'expired':
      return { bg: 'var(--danger-soft)', fg: 'var(--danger)' };
    case 'uploading':
      return { bg: 'var(--bg-subtle)', fg: 'var(--ink-secondary)' };
    default:
      return { bg: 'var(--bg-subtle)', fg: 'var(--ink-secondary)' };
  }
}

export function LibraryView(props: LibraryViewProps) {
  const api = window.yarn;
  const selected = props.recordings.find((r) => r.id === props.selectedId) ?? null;
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [defaultTier, setDefaultTier] = useState<StorageTier>('free');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [qrModal, setQrModal] = useState<{ title: string; shareUrl: string; qrSvg: string } | null>(
    null
  );
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed, selected?.id]);

  async function commitRename(id: string) {
    const clean = draftTitle.trim();
    setEditingTitleId(null);
    if (clean) {
      await props.onRename(id, clean);
    }
  }

  async function handleShareClick(rec: LocalRecording, tier: StorageTier = defaultTier) {
    setShareError(null);
    setBusyId(rec.id);
    try {
      const res = await props.onShare(rec.id, tier);
      if (res) {
        setQrModal(res);
        setCopiedNotice(true);
        window.setTimeout(() => setCopiedNotice(false), 2500);
      }
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function openExistingShareModal(rec: LocalRecording) {
    if (!api || !rec.share) return;
    const qrSvg = await api.generateQrSvg(rec.share.shareUrl);
    await api.copyToClipboard(rec.share.shareUrl);
    setQrModal({ title: rec.title, shareUrl: rec.share.shareUrl, qrSvg });
    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 2000);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {shareError && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            padding: '10px 14px',
            borderRadius: 8,
            fontSize: 13,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>Share error: {shareError}</span>
          <button type="button" onClick={() => setShareError(null)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: '#991b1b' }}>
            ✕
          </button>
        </div>
      )}

      {qrModal && (
        <div
          onClick={() => setQrModal(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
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
              borderRadius: 14,
              padding: 24,
              width: 380,
              maxWidth: '90vw',
              boxShadow: '0 20px 50px rgba(0,0,0,0.25)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 14,
            }}
          >
            <h3 style={{ margin: 0, fontSize: 17, textAlign: 'center' }}>{qrModal.title}</h3>
            <div
              style={{
                border: '1px solid var(--border)',
                borderRadius: 12,
                padding: 10,
                background: 'var(--bg-surface)',
              }}
              dangerouslySetInnerHTML={{ __html: qrModal.qrSvg }}
            />
            <div style={{ width: '100%', display: 'flex', gap: 6 }}>
              <input
                readOnly
                value={qrModal.shareUrl}
                style={{
                  flex: 1,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-strong)',
                  fontSize: 13,
                }}
              />
              <button
                type="button"
                onClick={async () => {
                  await api?.copyToClipboard(qrModal.shareUrl);
                  setCopiedNotice(true);
                  window.setTimeout(() => setCopiedNotice(false), 2000);
                }}
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--ink)',
                  color: 'var(--bg-surface)',
                  fontWeight: 600,
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                {copiedNotice ? 'Copied!' : 'Copy'}
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8, width: '100%' }}>
              <button
                type="button"
                onClick={() => void api?.openExternalUrl(qrModal.shareUrl)}
                style={{
                  flex: 1,
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-strong)',
                  background: 'var(--bg-surface)',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                Open in Browser
              </button>
              <button
                type="button"
                onClick={() => setQrModal(null)}
                style={{
                  padding: '8px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--bg-chrome)',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {props.recoverable.length > 0 && (
        <section
          style={{
            background: '#fffbeb',
            border: '1px solid #f59e0b',
            borderRadius: 10,
            padding: 14,
          }}
        >
          <strong style={{ color: '#92400e', fontSize: 14 }}>
            Unsaved recordings detected ({props.recoverable.length})
          </strong>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
            {props.recoverable.map((item) => (
              <div
                key={item.sessionId}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: 13,
                }}
              >
                <span>
                  Session <code>{item.sessionId}</code> · {item.segmentCount} segment(s) ·{' '}
                  {formatBytes(item.totalSizeBytes)}
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    disabled={busyId === item.sessionId}
                    onClick={async () => {
                      setBusyId(item.sessionId);
                      try {
                        await props.onRecover(item.sessionId);
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    style={{
                      background: 'var(--accent-solid)',
                      color: '#1C1C1E',
                      border: 'none',
                      borderRadius: 6,
                      padding: '5px 10px',
                      cursor: 'pointer',
                    }}
                  >
                    {busyId === item.sessionId ? 'Recovering…' : 'Recover'}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.sessionId}
                    onClick={() => void props.onDiscardRecoverable(item.sessionId)}
                    style={{
                      background: 'var(--bg-surface)',
                      color: 'var(--ink-muted)',
                      border: '1px solid var(--border-strong)',
                      borderRadius: 6,
                      padding: '5px 10px',
                      cursor: 'pointer',
                    }}
                  >
                    Discard
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {selected && (
        <section
          style={{
            border: '1px solid var(--border)',
            borderRadius: 12,
            padding: 16,
            background: 'var(--bg-subtle)',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12,
              gap: 12,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18 }}>{selected.title}</h2>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                {selected.width}×{selected.height} · {formatDuration(selected.durationMs)} ·{' '}
                {formatBytes(selected.sizeBytes)} · Local copy preserved
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {selected.share && selected.share.status === 'active' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void openExistingShareModal(selected)}
                    style={{ padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Copy Link / QR
                  </button>
                  {selected.share.storageTier !== 'byo' && props.byoConfigured && (
                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => void handleShareClick(selected, 'byo')}
                      title="Upload to your BYO bucket while preserving this exact short URL"
                      style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #bbf7d0', background: '#f0fdf4', color: 'var(--success)', fontWeight: 600, cursor: 'pointer' }}
                    >
                      Move to BYO
                    </button>
                  )}
                  {selected.share.storageTier === 'free' && props.paidActive && (
                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => void handleShareClick(selected, 'paid')}
                      title="Upgrade to permanent 2K hosting while preserving this exact short URL"
                      style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--accent-border)', background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600, cursor: 'pointer' }}
                    >
                      Move to Paid 2K
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void props.onUnpublish(selected.id)}
                    style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #fecaca', background: 'var(--bg-surface)', color: '#b91c1c', cursor: 'pointer' }}
                  >
                    Unpublish
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyId === selected.id}
                  onClick={() => void handleShareClick(selected, defaultTier)}
                  style={{ padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, cursor: 'pointer' }}
                >
                  {busyId === selected.id ? 'Sharing…' : `Share (${defaultTier.toUpperCase()})`}
                </button>
              )}
              <button
                type="button"
                onClick={() => props.onEdit(selected.id)}
                style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', fontWeight: 600, cursor: 'pointer' }}
              >
                Edit
              </button>
              <button
                type="button"
                onClick={() => void props.onReveal(selected.id)}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', cursor: 'pointer' }}
              >
                Reveal
              </button>
              <button
                type="button"
                onClick={() => props.onSelect(null)}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', cursor: 'pointer' }}
              >
                Close
              </button>
            </div>
          </div>

          {api && (
            <video
              ref={videoRef}
              key={selected.id}
              src={api.toMediaUrl(selected.mediaPath)}
              poster={selected.thumbnailPath ? api.toMediaUrl(selected.thumbnailPath) : undefined}
              controls
              playsInline
              style={{ width: '100%', maxHeight: 460, borderRadius: 10, background: '#000' }}
            />
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
              {selected.share?.status === 'active'
                ? `Shared link: ${selected.share.shareUrl}`
                : 'Stored locally. Share anytime as Free (45d), BYO (Permanent 4K), or Paid ($10/mo 2K).'}
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Speed:</span>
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
                    cursor: 'pointer',
                    fontSize: 12,
                  }}
                >
                  {s}x
                </button>
              ))}
            </div>
          </div>
        </section>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <input
          type="search"
          value={props.search}
          onChange={(e) => props.onSearchChange(e.target.value)}
          placeholder="Search local recordings…"
          style={{
            flex: 1,
            minWidth: 220,
            maxWidth: 340,
            padding: '8px 12px',
            borderRadius: 8,
            border: '1px solid var(--border-strong)',
            fontSize: 14,
          }}
        />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <label style={{ fontSize: 13, color: '#374151', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>Share via:</span>
            <select
              value={defaultTier}
              onChange={(e) => setDefaultTier(e.target.value as StorageTier)}
              style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
            >
              <option value="free">Free (45d · 1080p)</option>
              <option value="byo">
                BYO Permanent (4K){props.byoConfigured ? ' ✓' : ' — setup needed'}
              </option>
              <option value="paid">
                Paid 2K ($10/mo){props.paidActive ? ' ✓' : ' — upgrade'}
              </option>
            </select>
          </label>
          <button
            type="button"
            onClick={props.onOpenStoragePlan}
            style={{
              padding: '7px 10px',
              borderRadius: 8,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-surface)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Storage &amp; Plan
          </button>
          <button
            type="button"
            onClick={props.onNewRecording}
            style={{
              padding: '8px 16px',
              borderRadius: 8,
              border: 'none',
              background: '#dc2626',
              color: '#fff',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            + New Recording
          </button>
        </div>
      </div>

      {props.recordings.length === 0 ? (
        <div
          style={{
            textAlign: 'center',
            padding: '48px 24px',
            border: '1px dashed #d1d5db',
            borderRadius: 12,
            color: 'var(--ink-muted)',
          }}
        >
          <p style={{ margin: '0 0 12px', fontSize: 15 }}>
            {props.search ? 'No recordings match your search.' : 'Your local library is empty.'}
          </p>
          {!props.search && (
            <button
              type="button"
              onClick={props.onNewRecording}
              style={{
                padding: '8px 16px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--ink)',
                color: 'var(--bg-surface)',
                cursor: 'pointer',
              }}
            >
              Record your first video
            </button>
          )}
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(275px, 1fr))',
            gap: 14,
          }}
        >
          {props.recordings.map((rec) => {
            const badge = computeLibraryStatusBadge(rec.share);
            const colors = badgeColors(badge.kind);
            const isEditing = editingTitleId === rec.id;
            const prog = props.shareProgress[rec.id];
            const isSharing = prog && prog.stage !== 'done' && prog.stage !== 'error';

            return (
              <article
                key={rec.id}
                style={{
                  border: selected?.id === rec.id ? '2px solid var(--accent-solid)' : '1px solid var(--border)',
                  borderRadius: 10,
                  overflow: 'hidden',
                  background: 'var(--bg-surface)',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div
                  onClick={() => props.onSelect(rec.id)}
                  style={{
                    position: 'relative',
                    aspectRatio: '16 / 9',
                    background: 'var(--ink)',
                    cursor: 'pointer',
                  }}
                >
                  {rec.thumbnailPath && api ? (
                    <img
                      src={api.toMediaUrl(rec.thumbnailPath)}
                      alt={rec.title}
                      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                  ) : (
                    <div
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#9ca3af',
                        fontSize: 13,
                      }}
                    >
                      Click to play
                    </div>
                  )}
                  <span
                    style={{
                      position: 'absolute',
                      right: 8,
                      bottom: 8,
                      background: 'rgba(0,0,0,0.78)',
                      color: '#fff',
                      fontSize: 11,
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {formatDuration(rec.durationMs)}
                  </span>
                </div>

                <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {isEditing ? (
                    <input
                      autoFocus
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onBlur={() => void commitRename(rec.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRename(rec.id);
                        if (e.key === 'Escape') setEditingTitleId(null);
                      }}
                      style={{ fontSize: 14, padding: '4px 6px', borderRadius: 4, border: '1px solid var(--accent-solid)' }}
                    />
                  ) : (
                    <div
                      title="Double-click to rename"
                      onDoubleClick={() => {
                        setEditingTitleId(rec.id);
                        setDraftTitle(rec.title);
                      }}
                      style={{
                        fontWeight: 600,
                        fontSize: 14,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        cursor: 'text',
                      }}
                    >
                      {rec.title}
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                    <span
                      style={{
                        background: colors.bg,
                        color: colors.fg,
                        padding: '2px 8px',
                        borderRadius: 999,
                        fontWeight: 500,
                      }}
                    >
                      {badge.label}
                    </span>
                    <span style={{ color: 'var(--ink-muted)' }}>{formatBytes(rec.sizeBytes)}</span>
                  </div>

                  {isSharing && (
                    <div style={{ fontSize: 12, color: '#0369a1' }}>
                      <div>{prog.message ?? 'Sharing…'}</div>
                      <div style={{ height: 5, background: '#e0f2fe', borderRadius: 999, marginTop: 4, overflow: 'hidden' }}>
                        <div style={{ width: `${prog.percent}%`, height: '100%', background: '#0284c7' }} />
                      </div>
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                    {rec.share && badge.kind !== 'expired' && badge.kind !== 'local_only' ? (
                      <button
                        type="button"
                        onClick={() => void openExistingShareModal(rec)}
                        style={{ flex: 1, padding: '5px 8px', fontSize: 12, borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, cursor: 'pointer' }}
                      >
                        Link / QR
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busyId === rec.id}
                        onClick={() => void handleShareClick(rec)}
                        style={{ flex: 1, padding: '5px 8px', fontSize: 12, borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, cursor: 'pointer' }}
                      >
                        {badge.kind === 'expired' ? 'Restore Link' : 'Share'}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => props.onEdit(rec.id)}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', fontWeight: 600, cursor: 'pointer' }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingTitleId(rec.id);
                        setDraftTitle(rec.title);
                      }}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', cursor: 'pointer' }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => void props.onReveal(rec.id)}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', cursor: 'pointer' }}
                    >
                      Folder
                    </button>
                    <button
                      type="button"
                      onClick={() => void props.onDelete(rec.id)}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid #fecaca', background: 'var(--bg-surface)', color: '#dc2626', cursor: 'pointer' }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
