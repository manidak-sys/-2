import {
  MouthShape,
  SpeakingMood,
  VIDEO_ASPECTS,
  VideoAspectId,
  computeMouthShapeFromSamples,
  computeVideoFrameRect,
  getSubtitleForTime,
} from './lipSync';
import type { KnowledgeDoc, QaAnswerPayload, QaHistoryItem } from './qaKnowledge';

export interface TalkingVideoResult {
  blob: Blob;
  url: string;
  mimeType: string;
  extension: string;
  durationSec: number;
}

export interface TtsRequestParams {
  text: string;
  voiceName: string;
  style: SpeakingMood;
}

interface CachedAudio {
  key: string;
  buffer: AudioBuffer;
}

function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function pickSupportedVideoMimeType(): { mimeType: string; extension: string } {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: 'video/webm', extension: 'webm' };
  }
  const candidates = [
    { mimeType: 'video/webm', extension: 'webm' },
    { mimeType: 'video/mp4', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: 'video/webm', extension: 'webm' };
}

export function createTalkingVideoController() {
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let mediaDest: MediaStreamAudioDestinationNode | null = null;
  let silentKeepAliveStarted = false;
  let timeDomainData: Float32Array<ArrayBuffer> | null = null;
  let fallbackSampleBuf: Float32Array | null = null;

  let activeSource: AudioBufferSourceNode | null = null;
  let activeRecGain: GainNode | null = null;
  let activeBuffer: AudioBuffer | null = null;
  let customAudioBuffer: AudioBuffer | null = null;
  let cachedTts: CachedAudio | null = null;

  let isSpeaking = false;
  let isRecording = false;
  let currentMood: SpeakingMood = 'cheerful';
  let currentSubtitleText = '';
  let showSubtitles = true;
  let playbackStartedAt = 0;
  let playbackWallStartMs = 0;
  let playbackDuration = 0;

  let prevMouthOpen = 0;
  let prevMouthWide = 0;

  // Composite recording canvas
  let compositeCanvas: HTMLCanvasElement | null = null;
  let compositeCtx: CanvasRenderingContext2D | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];
  let activeAspect: VideoAspectId = '16:9';
  let activeEnvId = 'studio';
  let recordingStopTimer = 0;
  let playbackEndTimer = 0;
  let lastWebglCanvas: HTMLCanvasElement | null = null;
  let lastCompositeDrawMs = 0;

  // Mic capture state
  let micStream: MediaStream | null = null;
  let micRecorder: MediaRecorder | null = null;
  let micChunks: Blob[] = [];

  function ensureAudioContext(): AudioContext {
    if (!audioCtx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtx = new AudioCtx();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.35;
      analyser.connect(audioCtx.destination);
      mediaDest = audioCtx.createMediaStreamDestination();
      timeDomainData = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      fallbackSampleBuf = new Float32Array(analyser.fftSize);
    }
    if (!silentKeepAliveStarted && mediaDest) {
      try {
        const osc = audioCtx.createOscillator();
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        osc.connect(silentGain);
        silentGain.connect(mediaDest);
        osc.start();
        silentKeepAliveStarted = true;
      } catch {
        // Ignore if audio graph cannot start yet
      }
    }
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  async function ensureAudioRunning(): Promise<AudioContext> {
    const ctx = ensureAudioContext();
    if (ctx.state === 'suspended') {
      try {
        await Promise.race([
          ctx.resume(),
          new Promise<void>((resolve) => window.setTimeout(resolve, 250)),
        ]);
      } catch {
        // Ignore autoplay resume rejection
      }
    }
    return ctx;
  }

  function stopPlayback() {
    if (playbackEndTimer) {
      window.clearTimeout(playbackEndTimer);
      playbackEndTimer = 0;
    }
    if (activeSource) {
      try {
        activeSource.onended = null;
        activeSource.stop();
        activeSource.disconnect();
      } catch {
        // Already stopped
      }
      activeSource = null;
    }
    if (activeRecGain) {
      try {
        activeRecGain.disconnect();
      } catch {
        // Already disconnected
      }
      activeRecGain = null;
    }
    isSpeaking = false;
    prevMouthOpen = 0;
    prevMouthWide = 0;
  }

  function stopAll() {
    stopPlayback();
    if (recordingStopTimer) {
      window.clearTimeout(recordingStopTimer);
      recordingStopTimer = 0;
    }
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try {
        mediaRecorder.stop();
      } catch {
        // Ignore
      }
    }
    isRecording = false;
  }

  async function generateTtsBuffer(params: TtsRequestParams): Promise<AudioBuffer> {
    const cacheKey = `${params.voiceName}::${params.style}::${params.text}`;
    if (cachedTts && cachedTts.key === cacheKey) {
      return cachedTts.buffer;
    }

    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: params.text,
        voiceName: params.voiceName,
        style: params.style,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Voice generation failed (${res.status})`);
    }
    if (!data?.audioBase64) {
      throw new Error('Server returned empty audio.');
    }

    const ctx = await ensureAudioRunning();
    const arrayBuf = decodeBase64ToArrayBuffer(data.audioBase64);
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    cachedTts = { key: cacheKey, buffer: decoded };
    return decoded;
  }

  async function generateScript(topic: string, language: 'th' | 'en', tone: string): Promise<string> {
    const res = await fetch('/api/script', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, language, tone }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Script generation failed (${res.status})`);
    }
    return String(data.script || '').trim();
  }

  async function askGroundedQuestion(params: {
    question: string;
    documents: Array<Pick<KnowledgeDoc, 'title' | 'content'>>;
    history?: QaHistoryItem[];
  }): Promise<QaAnswerPayload> {
    const res = await fetch('/api/qa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: params.question,
        documents: params.documents.map((d) => ({ title: d.title, content: d.content })),
        history: params.history || [],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Could not answer question (${res.status})`);
    }
    return {
      answer: String(data.answer || ''),
      spokenAnswer: String(data.spokenAnswer || data.answer || ''),
      grounded: Boolean(data.grounded),
      citations: Array.isArray(data.citations) ? data.citations : [],
    };
  }

  async function loadAudioFile(file: File): Promise<AudioBuffer> {
    const ctx = await ensureAudioRunning();
    const arr = await file.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr.slice(0));
    customAudioBuffer = decoded;
    return decoded;
  }

  async function startMicRecording(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone recording is not supported in this browser.');
    }
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    micChunks = [];
    micRecorder = new MediaRecorder(micStream);
    micRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        micChunks.push(ev.data);
      }
    };
    micRecorder.start(100);
  }

  async function stopMicRecording(): Promise<AudioBuffer> {
    if (!micRecorder) {
      throw new Error('No active microphone recording.');
    }
    const recorder = micRecorder;
    const stream = micStream;
    micRecorder = null;
    micStream = null;

    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => {
        resolve(new Blob(micChunks, { type: recorder.mimeType || 'audio/webm' }));
      };
      recorder.onerror = () => reject(new Error('Microphone recording failed.'));
      if (recorder.state !== 'inactive') {
        recorder.stop();
      } else {
        resolve(new Blob(micChunks, { type: recorder.mimeType || 'audio/webm' }));
      }
    });

    stream?.getTracks().forEach((t) => t.stop());

    const ctx = await ensureAudioRunning();
    const arr = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr.slice(0));
    customAudioBuffer = decoded;
    return decoded;
  }

  function playBuffer(
    buffer: AudioBuffer,
    options: {
      mood: SpeakingMood;
      subtitleText: string;
      routeToRecorder: boolean;
      onEnded?: () => void;
    }
  ) {
    stopPlayback();
    const ctx = ensureAudioContext();
    if (!analyser || !mediaDest) {
      throw new Error('Audio pipeline not initialized.');
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(analyser);

    if (options.routeToRecorder) {
      const recGain = ctx.createGain();
      recGain.gain.value = 1.0;
      src.connect(recGain);
      recGain.connect(mediaDest);
      activeRecGain = recGain;
    }

    activeSource = src;
    activeBuffer = buffer;
    currentMood = options.mood;
    currentSubtitleText = options.subtitleText;
    playbackDuration = buffer.duration;
    playbackStartedAt = ctx.currentTime;
    playbackWallStartMs = performance.now();
    isSpeaking = true;

    let finished = false;
    const finishPlayback = () => {
      if (finished) return;
      finished = true;
      if (playbackEndTimer) {
        window.clearTimeout(playbackEndTimer);
        playbackEndTimer = 0;
      }
      if (activeSource === src) {
        isSpeaking = false;
        try {
          src.onended = null;
          src.disconnect();
        } catch {
          // Ignore
        }
        activeSource = null;
        if (activeRecGain) {
          try {
            activeRecGain.disconnect();
          } catch {
            // Ignore
          }
          activeRecGain = null;
        }
        options.onEnded?.();
      }
    };

    src.onended = finishPlayback;
    playbackEndTimer = window.setTimeout(finishPlayback, Math.ceil(buffer.duration * 1000) + 140);

    src.start(0);
  }

  async function previewSpeech(options: {
    useCustomAudio: boolean;
    ttsParams: TtsRequestParams;
    subtitleText: string;
    onEnded?: () => void;
  }): Promise<number> {
    await ensureAudioRunning();
    const buffer = options.useCustomAudio
      ? customAudioBuffer
      : await generateTtsBuffer(options.ttsParams);

    if (!buffer) {
      throw new Error('Please record your microphone or upload an audio file first.');
    }

    playBuffer(buffer, {
      mood: options.ttsParams.style,
      subtitleText: options.subtitleText,
      routeToRecorder: false,
      onEnded: options.onEnded,
    });
    return buffer.duration;
  }

  async function recordTalkingVideo(options: {
    useCustomAudio: boolean;
    ttsParams: TtsRequestParams;
    subtitleText: string;
    aspect: VideoAspectId;
    envId: string;
    includeSubtitles: boolean;
    onProgress?: (elapsedSec: number, totalSec: number) => void;
  }): Promise<TalkingVideoResult> {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Video recording (MediaRecorder) is not supported in this browser.');
    }

    const ctx = await ensureAudioRunning();
    const buffer = options.useCustomAudio
      ? customAudioBuffer
      : await generateTtsBuffer(options.ttsParams);

    if (!buffer) {
      throw new Error('Please record your microphone or upload an audio file first.');
    }

    stopAll();
    if (!mediaDest) {
      throw new Error('Audio stream destination unavailable.');
    }

    activeAspect = options.aspect;
    activeEnvId = options.envId;
    showSubtitles = options.includeSubtitles;

    const spec = VIDEO_ASPECTS[activeAspect] || VIDEO_ASPECTS['16:9'];
    if (!compositeCanvas) {
      compositeCanvas = document.createElement('canvas');
      compositeCtx = compositeCanvas.getContext('2d');
    }
    compositeCanvas.width = spec.width;
    compositeCanvas.height = spec.height;

    if (lastWebglCanvas) {
      drawCompositeFrame(lastWebglCanvas);
    }

    const canvasStream = compositeCanvas.captureStream(24);
    const includeAudioTrack = ctx.state === 'running';
    const combinedTracks = includeAudioTrack
      ? [...canvasStream.getVideoTracks(), ...mediaDest.stream.getAudioTracks()]
      : [...canvasStream.getVideoTracks()];
    const combinedStream = new MediaStream(combinedTracks);

    const { mimeType, extension } = pickSupportedVideoMimeType();
    recordedChunks = [];

    const recorder = new MediaRecorder(combinedStream, {
      mimeType,
      videoBitsPerSecond: 3_500_000,
    });
    mediaRecorder = recorder;

    return await new Promise<TalkingVideoResult>((resolve, reject) => {
      let settled = false;
      const startTimestamp = performance.now();
      const totalEstimated = buffer.duration + 0.9;

      const progressTimer = window.setInterval(() => {
        const elapsed = (performance.now() - startTimestamp) / 1000;
        options.onProgress?.(Math.min(elapsed, totalEstimated), totalEstimated);
      }, 150);

      // Keep feeding composite frames smoothly during software-WebGL pauses without double-drawing
      const frameTimer = window.setInterval(() => {
        if (isRecording && lastWebglCanvas && performance.now() - lastCompositeDrawMs >= 55) {
          drawCompositeFrame(lastWebglCanvas);
        }
      }, 60);

      const cleanup = () => {
        window.clearInterval(progressTimer);
        window.clearInterval(frameTimer);
        if (recordingStopTimer) {
          window.clearTimeout(recordingStopTimer);
          recordingStopTimer = 0;
        }
        isRecording = false;
        canvasStream.getTracks().forEach((t) => t.stop());
      };

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunks.push(ev.data);
        }
      };

      recorder.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Video recording encountered an error.'));
      };

      recorder.onstop = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const blob = new Blob(recordedChunks, { type: mimeType });
        if (blob.size === 0) {
          reject(new Error('Recorded video was empty. Please try again.'));
          return;
        }
        const url = URL.createObjectURL(blob);
        resolve({
          blob,
          url,
          mimeType,
          extension,
          durationSec: Math.max(1, Number((buffer.duration + 0.85).toFixed(1))),
        });
      };

      isRecording = true;
      recorder.start(200);

      // Lead-in 300ms so first frame and idle smile appear cleanly
      window.setTimeout(() => {
        if (!isRecording) return;
        playBuffer(buffer, {
          mood: options.ttsParams.style,
          subtitleText: options.subtitleText,
          routeToRecorder: includeAudioTrack,
          onEnded: () => {
            // Tail 550ms so Mochi's mouth closes smoothly into a smile at the end
            recordingStopTimer = window.setTimeout(() => {
              if (recorder.state === 'recording') {
                try {
                  recorder.requestData();
                } catch {
                  // Ignore
                }
                window.setTimeout(() => {
                  if (recorder.state !== 'inactive') {
                    recorder.stop();
                  }
                }, 80);
              }
            }, 550);
          },
        });
      }, 300);
    });
  }

  function drawCompositeFrame(webglCanvas: HTMLCanvasElement) {
    if (!compositeCanvas || !compositeCtx) return;
    lastCompositeDrawMs = performance.now();
    const w = compositeCanvas.width;
    const h = compositeCanvas.height;

    // 1. Draw backdrop matching the active scene
    if (activeEnvId === 'ar') {
      const arVideo = document.getElementById('ar-camera-video') as HTMLVideoElement | null;
      const arFallback = document.getElementById('ar-fallback-canvas') as HTMLCanvasElement | null;
      const bgSource = arVideo && arVideo.readyState >= 2 ? arVideo : arFallback;
      if (bgSource) {
        const srcW = bgSource instanceof HTMLVideoElement ? bgSource.videoWidth : bgSource.width;
        const srcH = bgSource instanceof HTMLVideoElement ? bgSource.videoHeight : bgSource.height;
        if (srcW > 0 && srcH > 0) {
          const crop = computeVideoFrameRect(srcW, srcH, w, h);
          compositeCtx.drawImage(bgSource, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
        }
      } else {
        compositeCtx.fillStyle = '#0f172a';
        compositeCtx.fillRect(0, 0, w, h);
      }
    } else if (activeEnvId === 'highrise') {
      const grad = compositeCtx.createRadialGradient(w * 0.5, h * 0.38, 10, w * 0.5, h * 0.45, Math.max(w, h) * 0.7);
      grad.addColorStop(0, '#311d3f');
      grad.addColorStop(0.65, '#161829');
      grad.addColorStop(1, '#0c0a0e');
      compositeCtx.fillStyle = grad;
      compositeCtx.fillRect(0, 0, w, h);
    } else if (activeEnvId === 'meadow') {
      const grad = compositeCtx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, '#1d4ed8');
      grad.addColorStop(0.55, '#60a5fa');
      grad.addColorStop(1, '#e0f2fe');
      compositeCtx.fillStyle = grad;
      compositeCtx.fillRect(0, 0, w, h);
    } else {
      const grad = compositeCtx.createRadialGradient(w * 0.5, h * 0.42, 10, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
      grad.addColorStop(0, '#141520');
      grad.addColorStop(0.55, '#06070b');
      grad.addColorStop(1, '#000000');
      compositeCtx.fillStyle = grad;
      compositeCtx.fillRect(0, 0, w, h);
    }

    // 2. Draw WebGL scene preserving exact proportions
    if (webglCanvas.width > 0 && webglCanvas.height > 0) {
      const crop = computeVideoFrameRect(webglCanvas.width, webglCanvas.height, w, h);
      compositeCtx.drawImage(
        webglCanvas,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        w,
        h
      );
    }

    // 3. Draw synchronized subtitles while speaking
    if (showSubtitles && isSpeaking && currentSubtitleText) {
      const elapsed =
        audioCtx && audioCtx.state === 'running'
          ? Math.max(0, audioCtx.currentTime - playbackStartedAt)
          : Math.max(0, (performance.now() - playbackWallStartMs) / 1000);
      const line = getSubtitleForTime(currentSubtitleText, elapsed, playbackDuration);
      if (line) {
        const fontSize = Math.round(Math.min(w, h) * 0.042);
        compositeCtx.save();
        compositeCtx.font = `600 ${fontSize}px "Google Sans", "Noto Sans Thai", system-ui, sans-serif`;
        compositeCtx.textAlign = 'center';
        compositeCtx.textBaseline = 'middle';

        const metrics = compositeCtx.measureText(line);
        const padX = fontSize * 0.85;
        const padY = fontSize * 0.48;
        const boxW = Math.min(w * 0.88, metrics.width + padX * 2);
        const boxH = fontSize + padY * 2;
        const boxX = (w - boxW) * 0.5;
        const boxY = h - boxH - Math.round(h * 0.065);

        compositeCtx.fillStyle = 'rgba(10, 12, 22, 0.76)';
        compositeCtx.beginPath();
        compositeCtx.roundRect(boxX, boxY, boxW, boxH, boxH * 0.45);
        compositeCtx.fill();

        compositeCtx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
        compositeCtx.lineWidth = 1.5;
        compositeCtx.stroke();

        compositeCtx.fillStyle = '#ffffff';
        compositeCtx.fillText(line, w * 0.5, boxY + boxH * 0.52, boxW - padX);
        compositeCtx.restore();
      }
    }
  }

  function sampleSpeechState(
    dt: number
  ): { isSpeaking: boolean; mouthOpen: number; mouthWide: number; tongueLift: number; energy: number; mood: SpeakingMood } {
    let shape: MouthShape = {
      mouthOpen: 0,
      mouthWide: 0,
      tongueLift: 0,
      energy: 0,
    };

    if (isSpeaking && analyser && timeDomainData) {
      analyser.getFloatTimeDomainData(timeDomainData);
      let peak = 0;
      for (let i = 0; i < timeDomainData.length; i++) {
        const a = Math.abs(timeDomainData[i]);
        if (a > peak) peak = a;
      }

      let sampleSource: ArrayLike<number> = timeDomainData;
      if (peak < 1e-4 && activeBuffer && fallbackSampleBuf) {
        const elapsedSec =
          audioCtx && audioCtx.state === 'running'
            ? Math.max(0, audioCtx.currentTime - playbackStartedAt)
            : Math.max(0, (performance.now() - playbackWallStartMs) / 1000);
        const channel = activeBuffer.getChannelData(0);
        const startIdx = Math.min(
          Math.max(0, Math.floor(elapsedSec * activeBuffer.sampleRate)),
          Math.max(0, channel.length - fallbackSampleBuf.length)
        );
        for (let i = 0; i < fallbackSampleBuf.length; i++) {
          fallbackSampleBuf[i] = channel[startIdx + i] || 0;
        }
        sampleSource = fallbackSampleBuf;
      }

      shape = computeMouthShapeFromSamples(sampleSource, prevMouthOpen, prevMouthWide, dt);
      prevMouthOpen = shape.mouthOpen;
      prevMouthWide = shape.mouthWide;
    } else if (prevMouthOpen > 0.005 || prevMouthWide > 0.005) {
      shape = computeMouthShapeFromSamples([], prevMouthOpen, prevMouthWide, dt);
      prevMouthOpen = shape.mouthOpen;
      prevMouthWide = shape.mouthWide;
    } else {
      prevMouthOpen = 0;
      prevMouthWide = 0;
    }

    return {
      isSpeaking,
      mouthOpen: shape.mouthOpen,
      mouthWide: shape.mouthWide,
      tongueLift: shape.tongueLift,
      energy: shape.energy,
      mood: currentMood,
    };
  }

  function captureCompositeFrame(webglCanvas: HTMLCanvasElement, envId: string) {
    activeEnvId = envId;
    lastWebglCanvas = webglCanvas;
    if (isRecording && performance.now() - lastCompositeDrawMs >= 38) {
      drawCompositeFrame(webglCanvas);
    }
  }

  /**
   * Convenience combined call if needed externally.
   */
  function stepAndCompositeFrame(
    dt: number,
    webglCanvas: HTMLCanvasElement,
    envId: string
  ) {
    const speech = sampleSpeechState(dt);
    captureCompositeFrame(webglCanvas, envId);
    return speech;
  }

  return {
    generateTtsBuffer,
    generateScript,
    askGroundedQuestion,
    loadAudioFile,
    startMicRecording,
    stopMicRecording,
    previewSpeech,
    recordTalkingVideo,
    sampleSpeechState,
    captureCompositeFrame,
    stepAndCompositeFrame,
    stopPlayback,
    stopAll,
    hasCustomAudio: () => Boolean(customAudioBuffer),
    getCustomAudioDuration: () => customAudioBuffer?.duration || 0,
    isSpeaking: () => isSpeaking,
    isRecording: () => isRecording,
    setAspect: (aspect: VideoAspectId) => {
      activeAspect = aspect;
    },
  };
}
