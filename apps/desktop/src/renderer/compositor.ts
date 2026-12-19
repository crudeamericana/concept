import type { CameraBubbleState } from '@freeloom/shared';

export interface CompositorHandle {
  stream: MediaStream;
  updateBubble: (state: CameraBubbleState) => void;
  stop: () => void;
}

/**
 * Spike B: Unified screen + circular camera bubble compositor.
 * Composites screen video + live webcam bubble onto an offscreen canvas using
 * normalized coordinates synced from the isolated floating bubble window,
 * guaranteeing identical circular bubble rendering across Display, Window, and Region modes.
 */
export async function createScreenAndBubbleCompositor(params: {
  screenStream: MediaStream;
  cameraStream: MediaStream | null;
  micStream: MediaStream | null;
  initialBubble: CameraBubbleState;
  fps?: number;
}): Promise<CompositorHandle> {
  const fps = params.fps ?? 30;
  let bubble: CameraBubbleState = { ...params.initialBubble };

  const screenVideo = document.createElement('video');
  screenVideo.srcObject = params.screenStream;
  screenVideo.muted = true;
  await screenVideo.play();

  let cameraVideo: HTMLVideoElement | null = null;
  if (params.cameraStream) {
    cameraVideo = document.createElement('video');
    cameraVideo.srcObject = params.cameraStream;
    cameraVideo.muted = true;
    await cameraVideo.play();
  }

  const width = Math.max(2, (screenVideo.videoWidth || 1280) & ~1);
  const height = Math.max(2, (screenVideo.videoHeight || 720) & ~1);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to initialize 2D canvas context for compositor');
  }

  let running = true;
  const drawFrame = () => {
    if (!running) return;

    ctx.drawImage(screenVideo, 0, 0, width, height);

    if (cameraVideo && bubble.visible && cameraVideo.readyState >= 2) {
      const diameter = Math.round(height * bubble.normSize);
      const radius = diameter / 2;
      const cx = Math.min(width - radius - 8, Math.max(radius + 8, Math.round(width * bubble.normX)));
      const cy = Math.min(height - radius - 8, Math.max(radius + 8, Math.round(height * bubble.normY)));

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();

      const camW = cameraVideo.videoWidth || diameter;
      const camH = cameraVideo.videoHeight || diameter;
      const cropSide = Math.min(camW, camH);
      const sx = (camW - cropSide) / 2;
      const sy = (camH - cropSide) / 2;

      if (bubble.mirrored) {
        ctx.translate(cx * 2, 0);
        ctx.scale(-1, 1);
      }

      ctx.drawImage(
        cameraVideo,
        sx,
        sy,
        cropSide,
        cropSide,
        cx - radius,
        cy - radius,
        diameter,
        diameter
      );
      ctx.restore();

      // Subtle crisp ring around bubble
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.stroke();
      ctx.restore();
    }
  };

  const intervalId = window.setInterval(drawFrame, Math.round(1000 / fps));
  drawFrame();

  const composedStream = canvas.captureStream(fps);

  // Mix system audio (if present on screenStream) + micStream via Web Audio API
  let audioCtx: AudioContext | null = null;
  const audioTracks = [
    ...params.screenStream.getAudioTracks(),
    ...(params.micStream?.getAudioTracks() ?? []),
  ];

  if (audioTracks.length > 0) {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    for (const track of audioTracks) {
      const src = audioCtx.createMediaStreamSource(new MediaStream([track]));
      src.connect(dest);
    }
    for (const mixedTrack of dest.stream.getAudioTracks()) {
      composedStream.addTrack(mixedTrack);
    }
  }

  return {
    stream: composedStream,
    updateBubble(state: CameraBubbleState) {
      bubble = { ...state };
    },
    stop() {
      running = false;
      window.clearInterval(intervalId);
      screenVideo.pause();
      cameraVideo?.pause();
      if (audioCtx) {
        void audioCtx.close();
      }
      for (const t of composedStream.getTracks()) {
        t.stop();
      }
    },
  };
}
