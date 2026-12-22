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

export interface ShareModalData {
  title: string;
  shareUrl: string;
  qrSvg: string;
}

interface LibraryViewProps {
  recordings: LocalRecording[];
  recoverable: RecoverableSession[];
  selectedId: string | null;
  search: string;
  shareProgress: Record<string, ShareProgressEvent>;
  byoConfigured: boolean;
  paidActive: boolean;
  externalQrModal?: ShareModalData | null;
  onClearExternalQrModal?: () => void;
  onSearchChange: (value: string) => void;
  onSelect: (id: string | null) => void;
  onEdit: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onReveal: (id: string) => Promise<void>;
  onShare: (id: string, tier: StorageTier) => Promise<ShareModalData | null>;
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
  const selectedBadge = selected ? computeLibraryStatusBadge(selected.share) : null;

  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const renameCommittedRef = useRef(false);

  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [defaultTier, setDefaultTier] = useState<StorageTier>('free');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [qrModal, setQrModal] = useState<ShareModalData | null>(null);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  // Two-step confirmation keys (e.g. "delete:<id>", "unpublish:<id>", "discard:<sessionId>")
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  function armConfirm(key: string) {
    setConfirmKey(key);
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = window.setTimeout(() => setConfirmKey(null), 4000);
  }

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  // Show QR modal when triggered externally (e.g., EditorView "Save & Share")
  useEffect(() => {
    if (props.externalQrModal) {
      setQrModal(props.externalQrModal);
      setCopiedNotice(true);
      const t = window.setTimeout(() => setCopiedNotice(false), 2500);
      props.onClearExternalQrModal?.();
      return () => window.clearTimeout(t);
    }
  }, [props.externalQrModal, props.onClearExternalQrModal]);

  // Escape closes QR modal
  useEffect(() => {
    if (!qrModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQrModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [qrModal]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed, selected?.id]);

  function startRename(rec: LocalRecording) {
    renameCommittedRef.current = false;
    setEditingTitleId(rec.id);
    setDraftTitle(rec.title);
  }

  async function commitRename(id: string) {
    if (renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    const clean = draftTitle.trim();
    setEditingTitleId(null);
    if (clean) {
      try {
        await props.onRename(id, clean);
      } catch (err) {
        setShareError(err instanceof Error ? err.message : String(err));
      }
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
    try {
      const qrSvg = await api.generateQrSvg(rec.share.shareUrl);
      await api.copyToClipboard(rec.share.shareUrl);
      setQrModal({ title: rec.title, shareUrl: rec.share.shareUrl, qrSvg });
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 2000);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteConfirmed(id: string) {
    setConfirmKey(null);
    setShareError(null);
    setBusyId(id);
    try {
      await props.onDelete(id);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleUnpublishConfirmed(id: string) {
    setConfirmKey(null);
    setShareError(null);
    setBusyId(id);
    try {
      await props.onUnpublish(id);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {shareError && (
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
          <span>Error: {shareError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setShareError(null)}
            style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--danger)', fontWeight: 700 }}
          >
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
            role="dialog"
            aria-modal="true"
            aria-label={`Share ${qrModal.title}`}
            onClick={(e) => e.stopPropagation()}
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              borderRadius: 14,
              padding: 24,
              width: 380,
              maxWidth: '90vw',
              boxShadow: '0 20px 50px rgba(0,0,0,0.35)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 14,
            }}
          >
            <h3 style={{ margin: 0, fontSize: 17, textAlign: 'center' }}>{qrModal.title}</h3>
            {/* Keep white backing behind dark QR SVG so cameras scan reliably even in Dark Mode */}
            <div
              style={{
                border: '1px solid var(--border)',
                borderRadius: 12,
                padding: 10,
                background: '#FFFFFF',
              }}
              dangerouslySetInnerHTML={{ __html: qrModal.qrSvg }}
            />
            <div style={{ width: '100%', display: 'flex', gap: 6 }}>
              <input
                readOnly
                aria-label="Share URL"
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
                  color: 'var(--ink)',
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
                  border: '1px solid var(--border)',
                  background: 'var(--bg-chrome)',
                  color: 'var(--ink)',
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
            background: 'var(--accent-soft)',
            border: '1px solid var(--accent-border)',
            borderRadius: 10,
            padding: 14,
          }}
        >
          <strong style={{ color: 'var(--accent)', fontSize: 14 }}>
            Unsaved recordings detected ({props.recoverable.length})
          </strong>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
            {props.recoverable.map((item) => {
              const discardKey = `discard:${item.sessionId}`;
              return (
                <div
                  key={item.sessionId}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 13,
                    gap: 8,
                    flexWrap: 'wrap',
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
                        setShareError(null);
                        setBusyId(item.sessionId);
                        try {
                          await props.onRecover(item.sessionId);
                        } catch (err) {
                          setShareError(err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusyId(null);
                        }
                      }}
                      style={{
                        background: 'var(--accent-solid)',
                        color: '#1C1C1E',
                        fontWeight: 600,
                        border: 'none',
                        borderRadius: 6,
                        padding: '5px 10px',
                        cursor: 'pointer',
                      }}
                    >
                      {busyId === item.sessionId ? 'Recovering…' : 'Recover'}
                    </button>
                    {confirmKey === discardKey ? (
                      <button
                        type="button"
                        disabled={busyId === item.sessionId}
                        onClick={async () => {
                          setConfirmKey(null);
                          setBusyId(item.sessionId);
                          try {
                            await props.onDiscardRecoverable(item.sessionId);
                          } catch (err) {
                            setShareError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        style={{
                          background: 'var(--danger-solid)',
                          color: '#FFFFFF',
                          fontWeight: 600,
                          border: 'none',
                          borderRadius: 6,
                          padding: '5px 10px',
                          cursor: 'pointer',
                        }}
                      >
                        Confirm Discard
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busyId === item.sessionId}
                        onClick={() => armConfirm(discardKey)}
                        style={{
                          background: 'var(--bg-surface)',
                          color: 'var(--ink-secondary)',
                          border: '1px solid var(--border-strong)',
                          borderRadius: 6,
                          padding: '5px 10px',
                          cursor: 'pointer',
                        }}
                      >
                        Discard
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {selected && selectedBadge && (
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
              flexWrap: 'wrap',
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18 }}>{selected.title}</h2>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                {selected.width}×{selected.height} · {formatDuration(selected.durationMs)} ·{' '}
                {formatBytes(selected.sizeBytes)} · Local copy preserved
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {selected.share &&
              selectedBadge.kind !== 'expired' &&
              selectedBadge.kind !== 'local_only' &&
              selectedBadge.kind !== 'uploading' ? (
                <>
                  <button
                    type="button"
                    onClick={() => void openExistingShareModal(selected)}
                    style={{ padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
                  >
                    Copy Link / QR
                  </button>
                  {selected.share.storageTier !== 'byo' && props.byoConfigured && (
                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => void handleShareClick(selected, 'byo')}
                      title="Upload to your BYO bucket while preserving this exact short URL"
                      style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--success-border)', background: 'var(--success-soft)', color: 'var(--success)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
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
                      style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--accent-border)', background: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
                    >
                      Move to Paid 2K
                    </button>
                  )}
                  {confirmKey === `unpublish:${selected.id}` ? (
                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => void handleUnpublishConfirmed(selected.id)}
                      style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: 'var(--danger-solid)', color: '#FFFFFF', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
                    >
                      Confirm Unpublish
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === selected.id}
                      onClick={() => armConfirm(`unpublish:${selected.id}`)}
                      style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--danger-border)', background: 'var(--bg-surface)', color: 'var(--danger)', fontSize: 13, cursor: 'pointer' }}
                    >
                      Unpublish
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyId === selected.id}
                  onClick={() => void handleShareClick(selected, defaultTier)}
                  style={{ padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--accent-solid)', color: '#1C1C1E', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
                >
                  {busyId === selected.id
                    ? 'Sharing…'
                    : selectedBadge.kind === 'expired'
                      ? `Restore Link (${defaultTier.toUpperCase()})`
                      : `Share (${defaultTier.toUpperCase()})`}
                </button>
              )}
              <button
                type="button"
                onClick={() => props.onEdit(selected.id)}
                style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}
              >
                Edit
              </button>
              <button
                type="button"
                onClick={() => void props.onReveal(selected.id)}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 13, cursor: 'pointer' }}
              >
                Reveal
              </button>
              <button
                type="button"
                onClick={() => props.onSelect(null)}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 13, cursor: 'pointer' }}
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
              onLoadedMetadata={(e) => {
                e.currentTarget.playbackRate = speed;
              }}
              style={{ width: '100%', maxHeight: 460, borderRadius: 10, background: '#000' }}
            />
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, gap: 10, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
              {selected.share &&
              selectedBadge.kind !== 'expired' &&
              selectedBadge.kind !== 'local_only'
                ? `Shared link: ${selected.share.shareUrl}`
                : selectedBadge.kind === 'expired'
                  ? 'Free link expired. Click Restore Link to re-upload to the same short URL.'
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
          aria-label="Search local recordings"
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
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label style={{ fontSize: 13, color: 'var(--ink-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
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
              color: 'var(--ink)',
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
              background: 'var(--danger-solid)',
              color: '#FFFFFF',
              fontWeight: 600,
              fontSize: 13,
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
            border: '1px dashed var(--border-strong)',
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
                fontWeight: 600,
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
            const delKey = `delete:${rec.id}`;
            const isActivelyShared =
              badge.kind === 'free_hosted' ||
              badge.kind === 'expiring_soon' ||
              badge.kind === 'byo' ||
              badge.kind === 'paid';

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
                <button
                  type="button"
                  onClick={() => props.onSelect(rec.id)}
                  aria-label={`Play ${rec.title}`}
                  style={{
                    position: 'relative',
                    aspectRatio: '16 / 9',
                    width: '100%',
                    padding: 0,
                    border: 'none',
                    background: '#1C1C1E',
                    cursor: 'pointer',
                    display: 'block',
                  }}
                >
                  {rec.thumbnailPath && api ? (
                    <img
                      src={api.toMediaUrl(rec.thumbnailPath)}
                      alt={rec.title}
                      style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                    />
                  ) : (
                    <div
                      style={{
                        width: '100%',
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#B8B8BE',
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
                      color: '#FFFFFF',
                      fontSize: 11,
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {formatDuration(rec.durationMs)}
                  </span>
                </button>

                <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {isEditing ? (
                    <input
                      autoFocus
                      maxLength={160}
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      onBlur={() => void commitRename(rec.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRename(rec.id);
                        if (e.key === 'Escape') {
                          renameCommittedRef.current = true;
                          setEditingTitleId(null);
                        }
                      }}
                      style={{ fontSize: 14, padding: '4px 6px', borderRadius: 4, border: '1px solid var(--accent-solid)' }}
                    />
                  ) : (
                    <div
                      title="Double-click to rename"
                      onDoubleClick={() => startRename(rec)}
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
                    <div style={{ fontSize: 12, color: 'var(--accent)' }}>
                      <div>{prog.message ?? 'Sharing…'}</div>
                      <div style={{ height: 5, background: 'var(--accent-soft)', borderRadius: 999, marginTop: 4, overflow: 'hidden' }}>
                        <div style={{ width: `${prog.percent}%`, height: '100%', background: 'var(--accent-solid)' }} />
                      </div>
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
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
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 600, cursor: 'pointer' }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => startRename(rec)}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', cursor: 'pointer' }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => void props.onReveal(rec.id)}
                      style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', cursor: 'pointer' }}
                    >
                      Folder
                    </button>
                    {confirmKey === delKey ? (
                      <button
                        type="button"
                        disabled={busyId === rec.id}
                        onClick={() => void handleDeleteConfirmed(rec.id)}
                        title={
                          isActivelyShared
                            ? 'Deletes local copy only; shared link stays live until unpublished'
                            : 'Permanently delete local recording'
                        }
                        style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: 'none', background: 'var(--danger-solid)', color: '#FFFFFF', fontWeight: 600, cursor: 'pointer' }}
                      >
                        {isActivelyShared ? 'Delete Local?' : 'Confirm?'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busyId === rec.id}
                        onClick={() => armConfirm(delKey)}
                        style={{ padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--danger-border)', background: 'var(--bg-surface)', color: 'var(--danger)', cursor: 'pointer' }}
                      >
                        Delete
                      </button>
                    )}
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
