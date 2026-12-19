import { useCallback, useEffect, useState } from 'react';
import type {
  FfmpegCapabilities,
  LocalRecording,
  RecoverableSession,
} from '@freeloom/shared';
import { LibraryView } from './LibraryView.js';
import { RecorderView } from './RecorderView.js';

type ActiveTab = 'record' | 'library';

export function App() {
  const api = window.freeloom;
  const [tab, setTab] = useState<ActiveTab>('record');
  const [ffmpegCaps, setFfmpegCaps] = useState<FfmpegCapabilities | null>(null);
  const [recordings, setRecordings] = useState<LocalRecording[]>([]);
  const [recoverable, setRecoverable] = useState<RecoverableSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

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
    void refreshLibrary(search);
  }, [api, refreshLibrary, search]);

  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 1040, margin: '0 auto', padding: '20px 24px 40px' }}>
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderBottom: '1px solid #e5e7eb',
          paddingBottom: 14,
          marginBottom: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Free Loom Desktop</h1>
          <nav style={{ display: 'flex', gap: 6 }}>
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
          </nav>
        </div>

        <div style={{ fontSize: 12, color: '#6b7280' }}>
          {ffmpegCaps
            ? ffmpegCaps.available
              ? `FFmpeg ready (${ffmpegCaps.preferredH264Encoder ?? 'none'})`
              : 'FFmpeg not found'
            : 'Checking FFmpeg…'}
        </div>
      </header>

      {tab === 'record' ? (
        <RecorderView
          onRecordingSaved={async (saved) => {
            await refreshLibrary(search);
            setSelectedId(saved.id);
            setTab('library');
          }}
        />
      ) : (
        <LibraryView
          recordings={recordings}
          recoverable={recoverable}
          selectedId={selectedId}
          search={search}
          onSearchChange={setSearch}
          onSelect={setSelectedId}
          onRename={async (id, title) => {
            if (!api) return;
            await api.renameRecording(id, title);
            await refreshLibrary(search);
          }}
          onDelete={async (id) => {
            if (!api) return;
            await api.deleteRecording(id);
            if (selectedId === id) setSelectedId(null);
            await refreshLibrary(search);
          }}
          onReveal={async (id) => {
            await api?.revealRecordingInFolder(id);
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
          onNewRecording={() => setTab('record')}
        />
      )}
    </div>
  );
}
