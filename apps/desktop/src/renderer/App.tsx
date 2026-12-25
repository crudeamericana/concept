import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DesktopSettings,
  FfmpegCapabilities,
  GuideDocument,
  LocalRecording,
  RecoverableSession,
  ShareProgressEvent,
  StorageTier,
  UpdateCheckResult,
} from '@yarn/shared';
import { AiModelsView } from './AiModelsView.js';
import { EditorView } from './EditorView.js';
import { GuideEditorView } from './GuideEditorView.js';
import { GuidesView } from './GuidesView.js';
import { LibraryView, type ShareModalData } from './LibraryView.js';
import { RecorderView } from './RecorderView.js';
import { StorageBillingView } from './StorageBillingView.js';
import { YarnIcon } from './YarnIcon.js';

type ActiveTab = 'record' | 'guides' | 'guide-editor' | 'library' | 'editor' | 'ai' | 'storage';

export function App() {
  const api = window.yarn;
  const [tab, setTab] = useState<ActiveTab>('record');
  const [ffmpegCaps, setFfmpegCaps] = useState<FfmpegCapabilities | null>(null);
  const [recordings, setRecordings] = useState<LocalRecording[]>([]);
  const [totalRecordingCount, setTotalRecordingCount] = useState<number>(0);
  const [guideCount, setGuideCount] = useState<number>(0);
  const [editingGuide, setEditingGuide] = useState<{ doc: GuideDocument; dir: string } | null>(null);
  const [recoverable, setRecoverable] = useState<RecoverableSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingRecording, setEditingRecording] = useState<LocalRecording | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [pendingTabSwitch, setPendingTabSwitch] = useState<ActiveTab | null>(null);
  const [recordingActive, setRecordingActive] = useState(false);

  const [search, setSearch] = useState('');
  const searchRef = useRef('');
  const searchSeqRef = useRef(0);

  const [shareProgress, setShareProgress] = useState<Record<string, ShareProgressEvent>>({});
  const [pendingQrModal, setPendingQrModal] = useState<ShareModalData | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [byoConfigured, setByoConfigured] = useState(false);
  const [paidActive, setPaidActive] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  const [showSettings, setShowSettings] = useState(false);
  const [settings, setSettings] = useState<DesktopSettings>({
    apiBaseUrl: 'https://yarn-api.inkandinvite-co.workers.dev',
  });
  const [draftApiUrl, setDraftApiUrl] = useState('https://yarn-api.inkandinvite-co.workers.dev');
  const [settingsError, setSettingsError] = useState<string | null>(null);

  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  const refreshStorageStatus = useCallback(async () => {
    if (!api) return;
    try {
      const [byo, acc] = await Promise.all([api.getByoConfig(), api.getAccountInfo()]);
      setByoConfigured(byo.configured);
      setPaidActive(acc?.plan === 'paid');
    } catch {
      // Non-fatal offline check
    }
  }, [api]);

  const refreshLibrary = useCallback(
    async (query?: string) => {
      if (!api) return;
      const reqId = ++searchSeqRef.current;
      const effectiveQuery = query ?? searchRef.current;
      const [list, recov, unfiltered] = await Promise.all([
        api.listRecordings(effectiveQuery),
        api.listRecoverableSessions(),
        effectiveQuery.trim() ? api.listRecordings() : Promise.resolve(null),
      ]);
      if (reqId !== searchSeqRef.current) return;

      setRecordings(list);
      setRecoverable(recov);
      const fullList = unfiltered ?? list;
      setTotalRecordingCount(fullList.length);
      setEditingRecording((prev) => {
        if (!prev) return null;
        return fullList.find((r) => r.id === prev.id) ?? null;
      });
    },
    [api]
  );

  // Mount-only initialization & share progress subscription
  useEffect(() => {
    if (!api) return;
    void api.probeFfmpeg().then(setFfmpegCaps);
    void api.guides?.list().then((list) => setGuideCount(list.length)).catch(() => null);
    void api.getSettings().then((s) => {
      setSettings(s);
      setDraftApiUrl(s.apiBaseUrl);
    });
    void refreshStorageStatus();

    const unsub = api.onShareProgress((evt) => {
      setShareProgress((prev) => ({ ...prev, [evt.recordingId]: evt }));
      if (evt.stage === 'uploading_thumbnail' || evt.stage === 'done' || evt.stage === 'error') {
        void refreshLibrary(searchRef.current);
      }
    });

    let lastStatusRefresh = Date.now();
    const onFocus = () => {
      if (Date.now() - lastStatusRefresh >= 5000) {
        lastStatusRefresh = Date.now();
        void refreshStorageStatus();
      }
    };
    window.addEventListener('focus', onFocus);

    return () => {
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [api, refreshLibrary, refreshStorageStatus]);

  // Debounced, race-guarded library search
  useEffect(() => {
    if (!api) return;
    const delay = search.trim() ? 150 : 0;
    const timer = window.setTimeout(() => {
      void refreshLibrary(search);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [api, refreshLibrary, search]);

  function requestTabChange(nextTab: ActiveTab) {
    if (nextTab === tab) return;
    if (tab === 'editor' && editorDirty) {
      setPendingTabSwitch(nextTab);
      return;
    }
    setPendingTabSwitch(null);
    setTab(nextTab);
    if (nextTab === 'library') {
      void refreshLibrary(searchRef.current);
    }
  }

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
              onClick={() => requestTabChange('record')}
            >
              Record{recordingActive ? ' ●' : ''}
            </button>
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'guides' || tab === 'guide-editor' ? 'page' : undefined}
              onClick={() => requestTabChange('guides')}
            >
              Guides ({guideCount})
            </button>
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'library' ? 'page' : undefined}
              onClick={() => requestTabChange('library')}
            >
              Library ({totalRecordingCount})
              {recoverable.length > 0 ? ` · ${recoverable.length} unsaved` : ''}
            </button>
            {editingRecording && (
              <button
                type="button"
                className="yarn-tab"
                aria-current={tab === 'editor' ? 'page' : undefined}
                onClick={() => requestTabChange('editor')}
              >
                Editor{editorDirty ? ' *' : ''}
              </button>
            )}
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'ai' ? 'page' : undefined}
              onClick={() => requestTabChange('ai')}
            >
              AI Models
            </button>
            <button
              type="button"
              className="yarn-tab"
              aria-current={tab === 'storage' ? 'page' : undefined}
              onClick={() => requestTabChange('storage')}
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
                } catch (err) {
                  setUpdateInfo({
                    currentVersion: api.appVersion,
                    latestVersion: null,
                    updateAvailable: false,
                    releaseUrl: null,
                    checkedAt: Date.now(),
                    error: err instanceof Error ? err.message : 'Update check failed',
                  });
                } finally {
                  setCheckingUpdates(false);
                }
              }}
              className="yarn-chip-btn"
              style={updateInfo?.error ? { borderColor: 'var(--danger-border)', color: 'var(--danger)' } : undefined}
              title={updateInfo?.error ?? 'Check GitHub Releases for newer desktop versions'}
            >
              {checkingUpdates
                ? 'Checking…'
                : updateInfo?.error
                  ? 'Update check failed — Retry'
                  : updateInfo
                    ? `v${updateInfo.currentVersion} ✓`
                    : `v${api?.appVersion ?? '0.1.0'}`}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setSettingsError(null);
              setShowSettings((prev) => !prev);
            }}
            className="yarn-chip-btn"
          >
            API
          </button>
        </div>
      </header>

      {globalError && (
        <div
          role="alert"
          style={{
            marginBottom: 14,
            background: 'var(--danger-soft)',
            border: '1px solid var(--danger-border)',
            color: 'var(--danger)',
            padding: '10px 14px',
            borderRadius: 10,
            fontSize: 13,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>{globalError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setGlobalError(null)}
            style={{ border: 'none', background: 'transparent', color: 'var(--danger)', cursor: 'pointer', fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {pendingTabSwitch && (
        <div
          role="alert"
          style={{
            marginBottom: 14,
            background: 'var(--accent-soft)',
            border: '1px solid var(--accent-border)',
            color: 'var(--ink)',
            padding: '10px 14px',
            borderRadius: 10,
            fontSize: 13,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <span>You have unsaved edits in the Editor. Leave without saving?</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="yarn-chip-btn"
              onClick={() => setPendingTabSwitch(null)}
            >
              Stay in Editor
            </button>
            <button
              type="button"
              className="yarn-primary-btn"
              onClick={() => {
                const target = pendingTabSwitch;
                setPendingTabSwitch(null);
                setEditorDirty(false);
                setTab(target);
                if (target === 'library') void refreshLibrary(searchRef.current);
              }}
            >
              Discard &amp; Leave
            </button>
          </div>
        </div>
      )}

      {showSettings && (
        <form
          className="yarn-panel"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!api) return;
            setSettingsError(null);
            try {
              const updated = await api.updateSettings({ apiBaseUrl: draftApiUrl });
              setSettings(updated);
              setDraftApiUrl(updated.apiBaseUrl);
              setShowSettings(false);
              await refreshStorageStatus();
            } catch (err) {
              setSettingsError(err instanceof Error ? err.message : String(err));
            }
          }}
          style={{
            marginBottom: 18,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 13,
          }}
        >
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <label htmlFor="api-base-url" style={{ fontWeight: 600 }}>
              Share API URL:
            </label>
            <input
              id="api-base-url"
              type="url"
              required
              className="yarn-input"
              value={draftApiUrl}
              onChange={(e) => setDraftApiUrl(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="submit" className="yarn-primary-btn">
              Save ({settings.apiBaseUrl !== draftApiUrl.trim().replace(/\/+$/, '') ? '*' : 'OK'})
            </button>
          </div>
          {settingsError && (
            <div role="alert" style={{ fontSize: 12, color: 'var(--danger)' }}>
              {settingsError}
            </div>
          )}
        </form>
      )}

      {/* Keep RecorderView mounted across tab switches so an active recording is never destroyed */}
      <div style={{ display: tab === 'record' ? 'block' : 'none' }}>
        <RecorderView
          onBusyChange={setRecordingActive}
          onRecordingSaved={async (saved) => {
            await refreshLibrary(searchRef.current);
            setSelectedId(saved.id);
            setTab('library');
          }}
        />
      </div>

      {tab === 'guides' && (
        <GuidesView
          onGuideListChanged={setGuideCount}
          onOpenGuide={async (doc) => {
            if (!api) return;
            const list = await api.guides.list();
            setGuideCount(list.length);
            const meta = list.find((g) => g.id === doc.id);
            setEditingGuide({ doc, dir: meta?.localDir ?? '' });
            setTab('guide-editor');
          }}
        />
      )}
      {tab === 'guide-editor' && editingGuide && (
        <GuideEditorView
          initialGuide={editingGuide.doc}
          guideDir={editingGuide.dir}
          onBack={() => {
            if (api) {
              void api.guides.list().then((l) => setGuideCount(l.length)).catch(() => null);
            }
            setTab('guides');
          }}
          onSaved={(savedDoc) => {
            setEditingGuide((prev) => (prev ? { ...prev, doc: savedDoc } : null));
          }}
        />
      )}
      {tab === 'ai' && <AiModelsView />}
      {tab === 'storage' && <StorageBillingView onStatusChanged={refreshStorageStatus} />}
      {tab === 'editor' && editingRecording && (
        <EditorView
          recording={editingRecording}
          onBack={() => requestTabChange('library')}
          onOpenAiModels={() => requestTabChange('ai')}
          onDirtyChange={setEditorDirty}
          onSaved={async () => {
            await refreshLibrary(searchRef.current);
          }}
          onShareAfterSave={async (recId) => {
            if (!api) return;
            setGlobalError(null);
            setEditorDirty(false);
            setSelectedId(recId);
            setTab('library');
            try {
              const tier: StorageTier = paidActive ? 'paid' : byoConfigured ? 'byo' : 'free';
              const res = await api.shareRecording(recId, tier);
              setPendingQrModal({
                title: res.recording.title,
                shareUrl: res.shareUrl,
                qrSvg: res.qrSvg,
              });
              await refreshLibrary(searchRef.current);
              await refreshStorageStatus();
            } catch (err) {
              setGlobalError(
                `Share failed: ${err instanceof Error ? err.message : String(err)}`
              );
              await refreshLibrary(searchRef.current);
            }
          }}
        />
      )}
      {tab === 'library' && (
        <LibraryView
          recordings={recordings}
          recoverable={recoverable}
          selectedId={selectedId}
          search={search}
          shareProgress={shareProgress}
          byoConfigured={byoConfigured}
          paidActive={paidActive}
          externalQrModal={pendingQrModal}
          onClearExternalQrModal={() => setPendingQrModal(null)}
          onSearchChange={setSearch}
          onSelect={setSelectedId}
          onEdit={(id) => {
            const target = recordings.find((r) => r.id === id) ?? null;
            if (target) {
              setEditingRecording(target);
              setEditorDirty(false);
              setTab('editor');
            }
          }}
          onRename={async (id, title) => {
            if (!api) return;
            await api.renameRecording(id, title);
            await refreshLibrary(searchRef.current);
          }}
          onDelete={async (id) => {
            if (!api) return;
            await api.deleteRecording(id);
            if (selectedId === id) setSelectedId(null);
            if (editingRecording?.id === id) {
              setEditingRecording(null);
              setEditorDirty(false);
            }
            await refreshLibrary(searchRef.current);
          }}
          onReveal={async (id) => {
            await api?.revealRecordingInFolder(id);
          }}
          onShare={async (id, tier: StorageTier) => {
            if (!api) return null;
            const res = await api.shareRecording(id, tier);
            await refreshLibrary(searchRef.current);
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
            await refreshLibrary(searchRef.current);
            await refreshStorageStatus();
          }}
          onRecover={async (sessionId) => {
            if (!api) return;
            const rec = await api.recoverSession(sessionId);
            await refreshLibrary(searchRef.current);
            setSelectedId(rec.id);
          }}
          onDiscardRecoverable={async (sessionId) => {
            if (!api) return;
            await api.discardRecoverableSession(sessionId);
            await refreshLibrary(searchRef.current);
          }}
          onOpenStoragePlan={() => requestTabChange('storage')}
          onNewRecording={() => requestTabChange('record')}
        />
      )}
    </div>
  );
}
