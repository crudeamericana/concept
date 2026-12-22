import type { CameraBubbleState, CaptureRegion } from '@yarn/shared';

export interface CompositorHandle {
  stream: MediaStream;
  width: number;
  height: number;
  fps: number;
  updateBubble: (state: CameraBubbleState) => void;
  setMicMuted: (muted: boolean) => void;
  getMicLevel: () => number;
  stop: () => void;
}

async function waitForVideoDimensions(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', finish);
      video.removeEventListener('loadeddata', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, 2000);
    video.addEventListener('loadedmetadata', finish, { once: true });
    video.addEventListener('loadeddata', finish, { once: true });
  });
}

/**
 * Unified screen + optional custom region crop + circular camera bubble compositor
 * with real-time mic gain/mute control and VU level metering.
 */
export async function createScreenAndBubbleCompositor(params: {
  screenStream: MediaStream;
  cameraStream: MediaStream | null;
  micStream: MediaStream | null;
  initialBubble: CameraBubbleState;
  region?: CaptureRegion | null;
  initialMuted?: boolean;
  fps?: number;
}): Promise<CompositorHandle> {
  const fps = params.fps ?? 30;
  let bubble: CameraBubbleState = { ...params.initialBubble };

  const screenVideo = document.createElement('video');
  screenVideo.srcObject = params.screenStream;
  screenVideo.muted = true;
  screenVideo.playsInline = true;
  await screenVideo.play();
  await waitForVideoDimensions(screenVideo);

  let cameraVideo: HTMLVideoElement | null = null;
  if (params.cameraStream) {
    cameraVideo = document.createElement('video');
    cameraVideo.srcObject = params.cameraStream;
    cameraVideo.muted = true;
    cameraVideo.playsInline = true;
    await cameraVideo.play();
    await waitForVideoDimensions(cameraVideo);
  }

  const rawW = screenVideo.videoWidth || 1280;
  const rawH = screenVideo.videoHeight || 720;

  const cropX = params.region ? Math.max(0, Math.floor(rawW * params.region.x)) : 0;
  const cropY = params.region ? Math.max(0, Math.floor(rawH * params.region.y)) : 0;
  const cropW = params.region
    ? Math.max(64, Math.min(rawW - cropX, Math.floor(rawW * params.region.width)))
    : rawW;
  const cropH = params.region
    ? Math.max(64, Math.min(rawH - cropY, Math.floor(rawH * params.region.height)))
    : rawH;

  // Ensure even dimensions for H.264 yuv420p encoding
  const width = Math.max(2, cropW & ~1);
  const height = Math.max(2, cropH & ~1);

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

    ctx.drawImage(screenVideo, cropX, cropY, width, height, 0, 0, width, height);

    if (cameraVideo && bubble.visible && cameraVideo.readyState >= 2) {
      // Scale bubble against full display height (matching floating bubble window size)
      const diameter = Math.min(Math.min(width, height) - 16, Math.max(64, Math.round(rawH * bubble.normSize)));
      const radius = diameter / 2;

      const absX = rawW * bubble.normX;
      const absY = rawH * bubble.normY;
      let cx: number;
      let cy: number;

      if (params.region) {
        cx = Math.round(absX - cropX);
        cy = Math.round(absY - cropY);
        // Skip drawing bubble if user dragged it completely outside the captured region
        if (cx + radius < 0 || cx - radius > width || cy + radius < 0 || cy - radius > height) {
          return;
        }
      } else {
        cx = Math.min(width - radius - 8, Math.max(radius + 8, Math.round(absX)));
        cy = Math.min(height - radius - 8, Math.max(radius + 8, Math.round(absY)));
      }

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

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.stroke();
      ctx.restore();
    }
  };

  const intervalId = window.setInterval(drawFrame, Math.round(1000 / fps));
  drawFrame();

  const composedStream = canvas.captureStream(fps);

  // Mix system audio + mic stream with mute gain node & live VU analyser
  let audioCtx: AudioContext | null = null;
  let micGain: GainNode | null = null;
  let micAnalyser: AnalyserNode | null = null;
  let analyserBuf: Float32Array<ArrayBuffer> | null = null;

  const sysAudioTracks = params.screenStream.getAudioTracks();
  const micAudioTracks = params.micStream?.getAudioTracks() ?? [];

  if (sysAudioTracks.length > 0 || micAudioTracks.length > 0) {
    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => undefined);
    }
    const dest = audioCtx.createMediaStreamDestination();

    for (const track of sysAudioTracks) {
      const src = audioCtx.createMediaStreamSource(new MediaStream([track]));
      src.connect(dest);
    }

    if (micAudioTracks.length > 0) {
      const micSrc = audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks));
      micGain = audioCtx.createGain();
      micGain.gain.value = params.initialMuted ? 0 : 1;

      micAnalyser = audioCtx.createAnalyser();
      micAnalyser.fftSize = 256;
      analyserBuf = new Float32Array(micAnalyser.fftSize);

      micSrc.connect(micGain);
      micGain.connect(micAnalyser);
      micGain.connect(dest);
    }

    for (const mixedTrack of dest.stream.getAudioTracks()) {
      composedStream.addTrack(mixedTrack);
    }
  }

  return {
    stream: composedStream,
    width,
    height,
    fps,
    updateBubble(state: CameraBubbleState) {
      bubble = { ...state };
    },
    setMicMuted(muted: boolean) {
      if (micGain) {
        micGain.gain.value = muted ? 0 : 1;
      }
      for (const track of micAudioTracks) {
        track.enabled = !muted;
      }
    },
    getMicLevel(): number {
      if (!micAnalyser || !analyserBuf) return 0;
      micAnalyser.getFloatTimeDomainData(analyserBuf);
      let sumSq = 0;
      for (let i = 0; i < analyserBuf.length; i++) {
        const sample = analyserBuf[i] ?? 0;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / analyserBuf.length);
      return Math.min(1, rms * 3.5);
    },
    stop() {
      running = false;
      window.clearInterval(intervalId);
      screenVideo.pause();
      screenVideo.srcObject = null;
      if (cameraVideo) {
        cameraVideo.pause();
        cameraVideo.srcObject = null;
      }
      if (audioCtx) {
        void audioCtx.close();
      }
      for (const t of composedStream.getTracks()) {
        t.stop();
      }
    },
  };
}
