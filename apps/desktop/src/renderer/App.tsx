import { useCallback, useEffect, useState } from 'react';
import type {
  DesktopSettings,
  FfmpegCapabilities,
  LocalRecording,
  RecoverableSession,
  ShareProgressEvent,
  StorageTier,
  UpdateCheckResult,
} from '@yarn/shared';
import { AiModelsView } from './AiModelsView.js';
import { EditorView } from './EditorView.js';
import { LibraryView } from './LibraryView.js';
import { RecorderView } from './RecorderView.js';
import { StorageBillingView } from './StorageBillingView.js';
import { YarnIcon } from './YarnIcon.js';

type ActiveTab = 'record' | 'library' | 'editor' | 'ai' | 'storage';

export function App() {
  const api = window.yarn;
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
  const [settings, setSettings] = useState<DesktopSettings>({
    apiBaseUrl: 'https://yarn-api.inkandinvite-co.workers.dev',
  });
  const [draftApiUrl, setDraftApiUrl] = useState('https://yarn-api.inkandinvite-co.workers.dev');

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
    <div className="yarn-shell">
      <header className="yarn-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <h1 className="yarn-brand">
            <YarnIcon size={24} />
            <span>Yarn</span>
          </h1>
          <nav className="yarn-segmented" aria-label="Main navigation">
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'record' ? 'page' : undefined}
              onClick={() => setTab('record')}
            >
              Record
            </button>
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'library' ? 'page' : undefined}
              onClick={() => {
                setTab('library');
                void refreshLibrary(search);
              }}
            >
              Library ({recordings.length})
              {recoverable.length > 0 ? ` · ${recoverable.length} unsaved` : ''}
            </button>
            {editingRecording && (
              <button
                type="button"
                className="yarn-tab"
                aria-current={tab === 'editor' ? 'page' : undefined}
                onClick={() => setTab('editor')}
              >
                Editor
              </button>
            )}
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'ai' ? 'page' : undefined}
              onClick={() => setTab('ai')}
            >
              AI Models
            </button>
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'storage' ? 'page' : undefined}
              onClick={() => setTab('storage')}
            >
              Storage &amp; Plan
            </button>
          </nav>
        </div>

        <div className="yarn-meta-bar">
          <span>
            <span
              className="yarn-status-dot"
              data-ready={ffmpegCaps?.available ? 'true' : 'false'}
              aria-hidden="true"
            />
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
              className="yarn-chip-btn yarn-chip-btn-accent"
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
              className="yarn-chip-btn"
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
            className="yarn-chip-btn"
          >
            API
          </button>
        </div>
      </header>

      {showSettings && (
        <section
          className="yarn-panel"
          style={{
            marginBottom: 18,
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
            className="yarn-input"
            value={draftApiUrl}
            onChange={(e) => setDraftApiUrl(e.target.value)}
            style={{ flex: 1 }}
          />
          <button
            type="button"
            className="yarn-primary-btn"
            onClick={async () => {
              if (!api) return;
              const updated = await api.updateSettings({ apiBaseUrl: draftApiUrl });
              setSettings(updated);
              setDraftApiUrl(updated.apiBaseUrl);
              setShowSettings(false);
              await refreshStorageStatus();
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
