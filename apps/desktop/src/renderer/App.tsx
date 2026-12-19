import { useCallback, useEffect, useState } from 'react';
import type {
  DesktopSettings,
  FfmpegCapabilities,
  LocalRecording,
  RecoverableSession,
  ShareProgressEvent,
  StorageTier,
  UpdateCheckResult,
} from '@freeloom/shared';
import { AiModelsView } from './AiModelsView.js';
import { EditorView } from './EditorView.js';
import { LibraryView } from './LibraryView.js';
import { RecorderView } from './RecorderView.js';
import { StorageBillingView } from './StorageBillingView.js';

type ActiveTab = 'record' | 'library' | 'editor' | 'ai' | 'storage';

export function App() {
  const api = window.freeloom;
  const [tab, setTab] = useState<ActiveTab>('record');
  const [ffmpegCaps, setFfmpegCaps] = useState<FfmpegCapabilities | null>(null);
  const [recordings, setRecordings] = useState<LocalRecording[]>([]);
  const [recoverable, setRecoverable] = useState<RecoverableSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [shareProgress, setShareProgress] = useState<Record<string, ShareProgressEvent>>({});
  const [byoConfigured, setByoConfigured] = useState(false);
  const [paidActive, setPaidActive] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  const [showSettings, setShowSettings] = useState(false);
  const [settings, setSettings] = useState<DesktopSettings>({ apiBaseUrl: 'http://localhost:8787' });
  const [draftApiUrl, setDraftApiUrl] = useState('http://localhost:8787');

  const refreshStorageStatus = useCallback(async () => {
    if (!api) return;
    const [byo, acc] = await Promise.all([api.getByoConfig(), api.getAccountInfo()]);
    setByoConfigured(byo.configured);
    setPaidActive(acc?.plan === 'paid');
  }, [api]);

  const refreshLibrary = useCallback(
    async (query?: string) => {
      if (!api) return;
      const [list, recov] = await Promise.all([
        api.listRecordings(query),
        api.listRecoverableSessions(),
      ]);
      setRecordings(list);
      setRecoverable(recov);
    },
    [api]
  );

  useEffect(() => {
    if (!api) return;
    void api.probeFfmpeg().then(setFfmpegCaps);
    void api.getSettings().then((s) => {
      setSettings(s);
      setDraftApiUrl(s.apiBaseUrl);
    });
    void refreshLibrary(search);
    void refreshStorageStatus();

    const unsub = api.onShareProgress((evt) => {
      setShareProgress((prev) => ({ ...prev, [evt.recordingId]: evt }));
      if (evt.stage === 'uploading_thumbnail' || evt.stage === 'done') {
        void refreshLibrary(search);
      }
    });
    return () => unsub();
  }, [api, refreshLibrary, refreshStorageStatus, search]);

  const editingRecording = recordings.find((r) => r.id === editingId) ?? null;

  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 1080, margin: '0 auto', padding: '20px 24px 40px' }}>
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: '1px solid #e5e7eb',
          paddingBottom: 14,
          marginBottom: 20,
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Free Loom Desktop</h1>
          <nav style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => setTab('record')}
              style={{
                padding: '6px 14px',
                borderRadius: 8,
                border: '1px solid #d1d5db',
                background: tab === 'record' ? '#111827' : '#fff',
                color: tab === 'record' ? '#fff' : '#111827',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Record
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('library');
                void refreshLibrary(search);
              }}
              style={{
                padding: '6px 14px',
                borderRadius: 8,
                border: '1px solid #d1d5db',
                background: tab === 'library' ? '#111827' : '#fff',
                color: tab === 'library' ? '#fff' : '#111827',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Library ({recordings.length})
              {recoverable.length > 0 ? ` · ${recoverable.length} unsaved` : ''}
            </button>
            {editingRecording && (
              <button
                type="button"
                onClick={() => setTab('editor')}
                style={{
                  padding: '6px 14px',
                  borderRadius: 8,
                  border: '1px solid #d1d5db',
                  background: tab === 'editor' ? '#2563eb' : '#fff',
                  color: tab === 'editor' ? '#fff' : '#111827',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Editor
              </button>
            )}
            <button
              type="button"
              onClick={() => setTab('ai')}
              style={{
                padding: '6px 14px',
                borderRadius: 8,
                border: '1px solid #d1d5db',
                background: tab === 'ai' ? '#166534' : '#fff',
                color: tab === 'ai' ? '#fff' : '#111827',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              AI Models
            </button>
            <button
              type="button"
              onClick={() => setTab('storage')}
              style={{
                padding: '6px 14px',
                borderRadius: 8,
                border: '1px solid #d1d5db',
                background: tab === 'storage' ? '#6d28d9' : '#fff',
                color: tab === 'storage' ? '#fff' : '#111827',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Storage &amp; Plan
            </button>
          </nav>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: '#6b7280' }}>
          <span>
            {ffmpegCaps
              ? ffmpegCaps.available
                ? `FFmpeg (${ffmpegCaps.preferredH264Encoder ?? 'none'})`
                : 'FFmpeg not found'
              : 'Checking FFmpeg…'}
          </span>
          {updateInfo?.updateAvailable && updateInfo.releaseUrl ? (
            <button
              type="button"
              onClick={() => void api?.openExternalUrl(updateInfo.releaseUrl!)}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: 'none',
                background: '#166534',
                color: '#fff',
                fontWeight: 600,
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              Update v{updateInfo.latestVersion}
            </button>
          ) : (
            <button
              type="button"
              disabled={checkingUpdates}
              onClick={async () => {
                if (!api) return;
                setCheckingUpdates(true);
                try {
                  setUpdateInfo(await api.checkForUpdates());
                } finally {
                  setCheckingUpdates(false);
                }
              }}
              style={{
                padding: '4px 8px',
                borderRadius: 6,
                border: '1px solid #e5e7eb',
                background: '#fff',
                color: '#4b5563',
                cursor: 'pointer',
                fontSize: 12,
              }}
              title="Check GitHub Releases for newer desktop versions"
            >
              {checkingUpdates
                ? 'Checking…'
                : updateInfo
                  ? `v${updateInfo.currentVersion} ✓`
                  : `v${api?.appVersion ?? '0.1.0'}`}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowSettings((prev) => !prev)}
            style={{
              padding: '4px 10px',
              borderRadius: 6,
              border: '1px solid #d1d5db',
              background: '#fff',
              color: '#111827',
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            API
          </button>
        </div>
      </header>

      {showSettings && (
        <section
          style={{
            border: '1px solid #e5e7eb',
            borderRadius: 10,
            padding: 14,
            marginBottom: 18,
            background: '#f9fafb',
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            fontSize: 13,
          }}
        >
          <label htmlFor="api-base-url" style={{ fontWeight: 600 }}>
            Share API URL:
          </label>
          <input
            id="api-base-url"
            value={draftApiUrl}
            onChange={(e) => setDraftApiUrl(e.target.value)}
            style={{ flex: 1, padding: '6px 10px', borderRadius: 6, border: '1px solid #d1d5db' }}
          />
          <button
            type="button"
            onClick={async () => {
              if (!api) return;
              const updated = await api.updateSettings({ apiBaseUrl: draftApiUrl });
              setSettings(updated);
              setDraftApiUrl(updated.apiBaseUrl);
              setShowSettings(false);
              await refreshStorageStatus();
            }}
            style={{
              padding: '6px 12px',
              borderRadius: 6,
              border: 'none',
              background: '#111827',
              color: '#fff',
              cursor: 'pointer',
            }}
          >
            Save ({settings.apiBaseUrl !== draftApiUrl ? '*' : 'OK'})
          </button>
        </section>
      )}

      {tab === 'record' ? (
        <RecorderView
          onRecordingSaved={async (saved) => {
            await refreshLibrary(search);
            setSelectedId(saved.id);
            setTab('library');
          }}
        />
      ) : tab === 'ai' ? (
        <AiModelsView />
      ) : tab === 'storage' ? (
        <StorageBillingView onStatusChanged={refreshStorageStatus} />
      ) : tab === 'editor' && editingRecording ? (
        <EditorView
          recording={editingRecording}
          onBack={() => setTab('library')}
          onOpenAiModels={() => setTab('ai')}
          onSaved={async () => {
            await refreshLibrary(search);
          }}
          onShareAfterSave={async (recId) => {
            if (!api) return;
            setSelectedId(recId);
            setTab('library');
            await api.shareRecording(recId, paidActive ? 'paid' : byoConfigured ? 'byo' : 'free');
            await refreshLibrary(search);
          }}
        />
      ) : (
        <LibraryView
          recordings={recordings}
          recoverable={recoverable}
          selectedId={selectedId}
          search={search}
          shareProgress={shareProgress}
          byoConfigured={byoConfigured}
          paidActive={paidActive}
          onSearchChange={setSearch}
          onSelect={setSelectedId}
          onEdit={(id) => {
            setEditingId(id);
            setTab('editor');
          }}
          onRename={async (id, title) => {
            if (!api) return;
            await api.renameRecording(id, title);
            await refreshLibrary(search);
          }}
          onDelete={async (id) => {
            if (!api) return;
            await api.deleteRecording(id);
            if (selectedId === id) setSelectedId(null);
            if (editingId === id) setEditingId(null);
            await refreshLibrary(search);
          }}
          onReveal={async (id) => {
            await api?.revealRecordingInFolder(id);
          }}
          onShare={async (id, tier: StorageTier) => {
            if (!api) return null;
            const res = await api.shareRecording(id, tier);
            await refreshLibrary(search);
            await refreshStorageStatus();
            return {
              title: res.recording.title,
              shareUrl: res.shareUrl,
              qrSvg: res.qrSvg,
            };
          }}
          onUnpublish={async (id) => {
            if (!api) return;
            await api.unpublishRecording(id);
            await refreshLibrary(search);
            await refreshStorageStatus();
          }}
          onRecover={async (sessionId) => {
            if (!api) return;
            const rec = await api.recoverSession(sessionId);
            await refreshLibrary(search);
            setSelectedId(rec.id);
          }}
          onDiscardRecoverable={async (sessionId) => {
            if (!api) return;
            await api.discardRecoverableSession(sessionId);
            await refreshLibrary(search);
          }}
          onOpenStoragePlan={() => setTab('storage')}
          onNewRecording={() => setTab('record')}
        />
      )}
    </div>
  );
}
