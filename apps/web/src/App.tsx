import { useEffect, useRef, useState } from 'react';
import {
  ALLOWED_REACTIONS,
  PLAYBACK_SPEEDS,
  type PlaybackSpeed,
  type PublicVideoPayload,
} from '@freeloom/shared';

function getVideoIdFromPath(): string | null {
  const seg = window.location.pathname.replace(/^\/+|\/+$/g, '');
  return seg.length >= 8 ? seg : null;
}

function formatTime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

export function App() {
  const videoId = getVideoIdFromPath();
  const [video, setVideo] = useState<PublicVideoPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!videoId) return;
    let cancelled = false;
    let pollTimer: number | undefined;

    const apiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

    async function load() {
      try {
        const res = await fetch(`${apiBase}/api/v1/videos/${encodeURIComponent(videoId!)}`);
        if (!res.ok) {
          if (!cancelled) setError(res.status === 404 ? 'Recording not found.' : 'Failed to load recording.');
          return;
        }
        const data = (await res.json()) as PublicVideoPayload;
        if (!cancelled) {
          setVideo(data);
          setError(null);
          if (data.status === 'uploading') {
            pollTimer = window.setTimeout(load, 3500);
          }
        }
      } catch {
        if (!cancelled) setError('Unable to reach video server.');
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  }, [videoId]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  }, [speed]);

  if (!videoId) {
    return (
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 680, margin: '64px auto', padding: '0 24px' }}>
        <h1>Free Loom Viewer</h1>
        <p>Open a shared recording link (e.g. <code>/&lt;video-id&gt;</code>) to watch, react, and leave timestamped comments with no account required.</p>
      </main>
    );
  }

  if (error) {
    return (
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 680, margin: '64px auto', padding: '0 24px' }}>
        <h1>Recording Unavailable</h1>
        <p>{error}</p>
      </main>
    );
  }

  if (!video) {
    return (
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 680, margin: '64px auto', padding: '0 24px' }}>
        <p>Loading recording…</p>
      </main>
    );
  }

  if (video.status === 'uploading') {
    return (
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 680, margin: '64px auto', padding: '0 24px' }}>
        <h1>{video.title}</h1>
        <p>The creator is finishing uploading this recording. Playback will appear automatically as soon as it is ready…</p>
      </main>
    );
  }

  if (video.status === 'expired') {
    return (
      <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 680, margin: '64px auto', padding: '0 24px' }}>
        <h1>{video.title}</h1>
        <p>This free-tier recording has expired. The creator can restore this exact link from their local Free Loom desktop library or move it to BYO / Paid permanent hosting.</p>
      </main>
    );
  }

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 960, margin: '32px auto', padding: '0 24px' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <h1 style={{ margin: 0, fontSize: 22 }}>{video.title}</h1>
        <span style={{ fontSize: 13, color: '#555' }}>
          {video.storageTier.toUpperCase()} · {formatTime(video.durationMs)}
        </span>
      </header>

      {video.mediaUrl && (
        <video
          ref={videoRef}
          src={video.mediaUrl}
          poster={video.thumbnailUrl ?? undefined}
          controls
          playsInline
          style={{ width: '100%', borderRadius: 12, background: '#000' }}
        />
      )}

      <section style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12 }}>
        <div style={{ display: 'flex', gap: 8 }}>
          {ALLOWED_REACTIONS.map((emoji) => (
            <button key={emoji} type="button" style={{ fontSize: 18, padding: '4px 10px', cursor: 'pointer' }}>
              {emoji}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {PLAYBACK_SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              style={{
                padding: '4px 8px',
                fontWeight: speed === s ? 700 : 400,
                cursor: 'pointer',
              }}
            >
              {s}x
            </button>
          ))}
        </div>
      </section>
    </main>
  );
}
