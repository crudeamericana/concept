import { useEffect, useRef, useState } from 'react';
import type { CameraBubbleState } from '@yarn/shared';

export function BubbleView() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mirrored, setMirrored] = useState(true);
  const [cameraError, setCameraError] = useState(false);

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    let disposed = false;
    let stream: MediaStream | null = null;
    void navigator.mediaDevices
      .getUserMedia({ video: { width: 480, height: 480 }, audio: false })
      .then((s) => {
        if (disposed) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        setCameraError(false);
        if (videoRef.current) {
          videoRef.current.srcObject = s;
        }
      })
      .catch(() => {
        if (!disposed) {
          setCameraError(true);
        }
      });

    void window.yarn?.getCameraBubbleState().then((st: CameraBubbleState) => {
      if (!disposed) setMirrored(st.mirrored);
    });
    const unsubscribe = window.yarn?.onCameraBubbleChanged((st) => {
      if (!disposed) setMirrored(st.mirrored);
    });

    return () => {
      disposed = true;
      unsubscribe?.();
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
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
        background: '#1C1C1E',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#B8B8BE',
        fontSize: 12,
        textAlign: 'center',
        // Electron draggable frameless window region
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      {cameraError ? (
        <span style={{ padding: 12 }}>Camera unavailable</span>
      ) : (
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
      )}
    </div>
  );
}
