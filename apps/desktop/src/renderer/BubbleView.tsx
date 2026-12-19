import { useEffect, useRef, useState } from 'react';
import type { CameraBubbleState } from '@freeloom/shared';

export function BubbleView() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mirrored, setMirrored] = useState(true);

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    let stream: MediaStream | null = null;
    void navigator.mediaDevices
      .getUserMedia({ video: { width: 480, height: 480 }, audio: false })
      .then((s) => {
        stream = s;
        if (videoRef.current) {
          videoRef.current.srcObject = s;
        }
      })
      .catch(() => {
        // Camera unavailable in headless or denied environments
      });

    void window.freeloom?.getCameraBubbleState().then((st: CameraBubbleState) => {
      setMirrored(st.mirrored);
    });
    const unsubscribe = window.freeloom?.onCameraBubbleChanged((st) => {
      setMirrored(st.mirrored);
    });

    return () => {
      unsubscribe?.();
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        borderRadius: '50%',
        overflow: 'hidden',
        border: '3px solid rgba(255, 255, 255, 0.9)',
        boxSizing: 'border-box',
        background: '#111',
        // Electron draggable frameless window region
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: mirrored ? 'scaleX(-1)' : 'none',
        }}
      />
    </div>
  );
}
