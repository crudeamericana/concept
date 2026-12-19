import { useEffect, useRef, useState } from 'react';
import type {
  CameraBubbleState,
  CaptureSource,
  FfmpegCapabilities,
  SpikeExportResult,
  StorageTier,
} from '@freeloom/shared';
import { createScreenAndBubbleCompositor, type CompositorHandle } from './compositor.js';

export function App() {
  const api = window.freeloom;
  const [sources, setSources] = useState<CaptureSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [includeSystemAudio, setIncludeSystemAudio] = useState(true);
  const [includeMic, setIncludeMic] = useState(true);
  const [storageTier, setStorageTier] = useState<StorageTier>('free');
  const [bubble, setBubble] = useState<CameraBubbleState>({
    visible: false,
    normX: 0.88,
    normY: 0.82,
    normSize: 0.22,
    mirrored: true,
  });
  const [ffmpegCaps, setFfmpegCaps] = useState<FfmpegCapabilities | null>(null);
  const [recording, setRecording] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusLog, setStatusLog] = useState<string>('Ready for Phase 0 spike verification.');
  const [exportResult, setExportResult] = useState<SpikeExportResult | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const compositorRef = useRef<CompositorHandle | null>(null);
  const streamsRef = useRef<MediaStream[]>([]);
  const sessionIdRef = useRef<string>('');
  const pendingWritesRef = useRef<Promise<unknown>[]>([]);

  useEffect(() => {
    if (!api) return;
    void api.probeFfmpeg().then(setFfmpegCaps);
    void api.getCameraBubbleState().then(setBubble);
    void api.listCaptureSources().then((list) => {
      setSources(list);
      if (list[0]) setSelectedSourceId(list[0].id);
    });

    const unsub = api.onCameraBubbleChanged((next) => {
      setBubble(next);
      compositorRef.current?.updateBubble(next);
    });
    return () => unsub();
  }, [api]);

  async function refreshSources() {
    if (!api) return;
    const list = await api.listCaptureSources();
    setSources(list);
    if (!selectedSourceId && list[0]) setSelectedSourceId(list[0].id);
  }

  async function toggleBubble() {
    if (!api) return;
    const next = await api.setCameraBubbleVisible(!bubble.visible);
    setBubble(next);
  }

  async function updateBubbleSize(normSize: number) {
    if (!api) return;
    const next = await api.updateCameraBubble({ normSize });
    setBubble(next);
  }

  async function startRecording() {
    if (!api || !selectedSourceId) return;
    try {
      setExportResult(null);
      setStatusLog('Requesting screen + loopback audio + camera + mic streams…');
      await api.selectCaptureSource(selectedSourceId, includeSystemAudio);

      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: includeSystemAudio,
      });
      streamsRef.current = [screenStream];

      let cameraStream: MediaStream | null = null;
      if (bubble.visible) {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { width: 480, height: 480 },
          audio: false,
        });
        streamsRef.current.push(cameraStream);
      }

      let micStream: MediaStream | null = null;
      if (includeMic) {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        streamsRef.current.push(micStream);
      }

      const compositor = await createScreenAndBubbleCompositor({
        screenStream,
        cameraStream,
        micStream,
        initialBubble: bubble,
        fps: 30,
      });
      compositorRef.current = compositor;

      const sessionId = `spike-${Date.now()}`;
      sessionIdRef.current = sessionId;
      pendingWritesRef.current = [];
      let chunkIndex = 0;

      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      const recorder = new MediaRecorder(compositor.stream, {
        mimeType,
        videoBitsPerSecond: 4_000_000,
      });

      recorder.ondataavailable = (evt) => {
        if (evt.data.size > 0) {
          const idx = chunkIndex++;
          const writePromise = evt.data.arrayBuffer().then((buf) =>
            api.saveRecordingChunk(sessionId, idx, new Uint8Array(buf))
          );
          pendingWritesRef.current.push(writePromise);
        }
      };

      recorder.start(1000);
      recorderRef.current = recorder;
      await api.setHudVisible(true);
      setRecording(true);
      setStatusLog(`Recording session ${sessionId} (crash-safe 1s chunks)…`);
    } catch (err) {
      setStatusLog(`Recording failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function stopAndExport() {
    if (!api || !recorderRef.current) return;
    setRecording(false);
    setExporting(true);
    setStatusLog('Stopping capture and flushing final chunk…');

    const recorder = recorderRef.current;
    recorderRef.current = null;

    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.stop();
    });

    await Promise.all(pendingWritesRef.current);
    compositorRef.current?.stop();
    compositorRef.current = null;
    for (const s of streamsRef.current) {
      s.getTracks().forEach((t) => t.stop());
    }
    streamsRef.current = [];
    await api.setHudVisible(false);

    try {
      setStatusLog(`Running Spike C FFmpeg faststart export (${storageTier} tier)…`);
      const res = await api.finalizeAndExportSpike(sessionIdRef.current, storageTier);
      setExportResult(res);
      setStatusLog(
        `Export complete: ${res.outputPath} (${res.encoderUsed}, faststart=${res.faststartVerified ? 'PASS' : 'FAIL'})`
      );
    } catch (err) {
      setStatusLog(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 940, margin: '24px auto', padding: '0 24px' }}>
      <h1 style={{ marginBottom: 4 }}>Free Loom Desktop — Phase 0 Spike Harness</h1>
      <p style={{ color: '#555', marginTop: 0 }}>
        Platform: <strong>{api?.platform ?? 'browser preview'}</strong> · Verify Capture + Loopback Audio (Spike A), Isolated Camera Bubble/HUD (Spike B), and FFmpeg Faststart Export (Spike C).
      </p>

      <section style={{ border: '1px solid #ddd', borderRadius: 10, padding: 16, marginBottom: 16 }}>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>Spike C — FFmpeg &amp; Encoder Probe</h2>
        {ffmpegCaps ? (
          <div style={{ fontSize: 14, lineHeight: 1.6 }}>
            <div>Status: <strong>{ffmpegCaps.available ? 'Available' : 'Not Found'}</strong></div>
            <div>Preferred H.264 Encoder: <code>{ffmpegCaps.preferredH264Encoder ?? 'none'}</code> (LGPL-compatible: {ffmpegCaps.isLgplCompatibleChoice ? 'Yes' : 'No — GPL fallback'})</div>
            <div>All H.264 Encoders: <code>{ffmpegCaps.availableH264Encoders.join(', ') || 'none'}</code></div>
            <div>RNNoise (<code>arnndn</code>): {ffmpegCaps.supportsRnnoise ? 'Supported' : 'Not present'}</div>
          </div>
        ) : (
          <p>Probing FFmpeg…</p>
        )}
      </section>

      <section style={{ border: '1px solid #ddd', borderRadius: 10, padding: 16, marginBottom: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>Spike A — Capture Source &amp; Audio</h2>
          <button type="button" onClick={() => void refreshSources()}>Refresh Sources</button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10, marginBottom: 12 }}>
          {sources.map((src) => (
            <button
              key={src.id}
              type="button"
              onClick={() => setSelectedSourceId(src.id)}
              style={{
                textAlign: 'left',
                padding: 8,
                borderRadius: 8,
                border: selectedSourceId === src.id ? '2px solid #2563eb' : '1px solid #ccc',
                background: '#fff',
                cursor: 'pointer',
              }}
            >
              <img src={src.thumbnailDataUrl} alt={src.name} style={{ width: '100%', borderRadius: 4 }} />
              <div style={{ fontSize: 12, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                [{src.kind}] {src.name}
              </div>
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 14 }}>
          <label>
            <input type="checkbox" checked={includeSystemAudio} onChange={(e) => setIncludeSystemAudio(e.target.checked)} /> Include system audio (loopback)
          </label>
          <label>
            <input type="checkbox" checked={includeMic} onChange={(e) => setIncludeMic(e.target.checked)} /> Include microphone
          </label>
          <label>
            Export tier:{' '}
            <select value={storageTier} onChange={(e) => setStorageTier(e.target.value as StorageTier)}>
              <option value="free">Free (max 1080p)</option>
              <option value="paid">Paid (max 2K / 1440p)</option>
              <option value="byo">BYO (uncapped)</option>
            </select>
          </label>
        </div>
      </section>

      <section style={{ border: '1px solid #ddd', borderRadius: 10, padding: 16, marginBottom: 16 }}>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>Spike B — Isolated Draggable Camera Bubble</h2>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" onClick={() => void toggleBubble()}>
            {bubble.visible ? 'Hide Camera Bubble' : 'Show Camera Bubble'}
          </button>
          <button type="button" onClick={() => void updateBubbleSize(0.16)}>Small</button>
          <button type="button" onClick={() => void updateBubbleSize(0.22)}>Medium</button>
          <button type="button" onClick={() => void updateBubbleSize(0.28)}>Large</button>
          <span style={{ fontSize: 13, color: '#555' }}>
            Normalized pos: ({bubble.normX.toFixed(2)}, {bubble.normY.toFixed(2)}) · size: {Math.round(bubble.normSize * 100)}%
          </span>
        </div>
      </section>

      <section style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 16 }}>
        {!recording ? (
          <button
            type="button"
            disabled={!selectedSourceId || exporting}
            onClick={() => void startRecording()}
            style={{ padding: '10px 18px', fontWeight: 600, background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}
          >
            Start Spike Recording
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void stopAndExport()}
            style={{ padding: '10px 18px', fontWeight: 600, background: '#111827', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}
          >
            Stop &amp; Export Faststart MP4
          </button>
        )}
        <span style={{ fontSize: 14 }}>{statusLog}</span>
      </section>

      {exportResult && (
        <pre style={{ background: '#f5f5f5', padding: 12, borderRadius: 8, fontSize: 13, overflowX: 'auto' }}>
          {JSON.stringify(exportResult, null, 2)}
        </pre>
      )}
    </main>
  );
}
