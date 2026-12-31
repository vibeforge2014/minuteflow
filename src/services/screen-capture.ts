/**
 * 收录一个窗口的画面：低帧率取流，每 2 秒缩成灰度网格判断画面停住没有，停住了才截一张图。
 * 视频流只在内存里，不录制、不落盘；窗口关闭或停止收录时立即释放。
 */
import { isElectronRuntime } from "../lib/api";
import { openDemoStream } from "../lib/browser-pages";
import { createPageDetector, grayGrid, SCREEN_GRID, SCREEN_SAMPLE_MS } from "../../shared/screen-pages.mjs";

/** 图片长边：1920 时表格里的小字仍能认全，一张约 100 KB。 */
export const PAGE_IMAGE_EDGE = 1920;
const JPEG_QUALITY = 0.85;

export interface CapturedFrame { image: ArrayBuffer; startMs: number; seenMs: number }

/** 把图像缩到长边 1920 以内并压成 JPEG。 */
export async function encodePage(source: CanvasImageSource, width: number, height: number): Promise<ArrayBuffer> {
  const scale = Math.min(1, PAGE_IMAGE_EDGE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法处理这张图片。");
  // JPEG 没有透明度：透明底的截图要先铺白，否则会变成黑底。
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
  if (!blob) throw new Error("无法处理这张图片。");
  return blob.arrayBuffer();
}

/** 用户拖入、粘贴或选取的图片。HEIC 浏览器解不开，原样交给主进程转换。 */
export async function encodePhoto(file: File): Promise<ArrayBuffer> {
  if (/\.hei[cf]$/i.test(file.name) || /^image\/hei[cf]/.test(file.type)) return file.arrayBuffer();
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error(`「${file.name || "图片"}」无法读取，请使用 JPEG、PNG 或 HEIC。`); });
  try {
    return await encodePage(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

export const isImageFile = (file: File) => /^image\//.test(file.type) || /\.hei[cf]$/i.test(file.name);

async function openWindowStream(sourceId: string): Promise<MediaStream> {
  if (!isElectronRuntime) return openDemoStream();
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    // Electron 按窗口取流的写法，不在标准类型里。
    video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: sourceId, maxFrameRate: 2, maxWidth: 3840, maxHeight: 2400 } } as unknown as MediaTrackConstraints
  });
}

export class ScreenCapture {
  private stream: MediaStream | null = null;
  private video = document.createElement("video");
  private grid = document.createElement("canvas");
  private timer: number | null = null;
  private detector = createPageDetector();
  private busy = false;

  constructor(private options: {
    /** 录音时间轴上的当前位置；暂停录音时返回 null，画面也不收。 */
    position(): number | null;
    /** 画面停住了，用 capture 截下这一张；返回的 Promise 完成前不会再截下一张。截图和保存的失败都在这里处理。 */
    onFrame(capture: () => Promise<CapturedFrame>): Promise<void>;
    /** 窗口被关掉或系统收回了画面。 */
    onEnded(): void;
  }) {}

  async start(sourceId: string, auto: boolean) {
    const stream = await openWindowStream(sourceId);
    this.stream = stream;
    stream.getVideoTracks()[0].addEventListener("ended", () => {
      if (this.stream !== stream) return;
      this.stop();
      this.options.onEnded();
    });
    this.video.muted = true;
    this.video.srcObject = stream;
    await this.video.play();
    if (!auto) return;
    this.grid.width = SCREEN_GRID.width;
    this.grid.height = SCREEN_GRID.height;
    void this.sample();
    this.timer = window.setInterval(() => void this.sample(), SCREEN_SAMPLE_MS);
  }

  private async sample() {
    const position = this.options.position();
    if (position === null || this.busy || !this.video.videoWidth) return;
    const context = this.grid.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.imageSmoothingQuality = "high";
    context.drawImage(this.video, 0, 0, SCREEN_GRID.width, SCREEN_GRID.height);
    const hit = this.detector.push(grayGrid(context.getImageData(0, 0, SCREEN_GRID.width, SCREEN_GRID.height).data), position);
    if (!hit) return;
    this.busy = true;
    try {
      await this.options.onFrame(async () => ({ image: await this.snapshot(), startMs: hit.sinceMs, seenMs: position }));
    } finally {
      this.busy = false;
    }
  }

  /** 立刻截下当前画面。 */
  async snapshot() {
    // 刚取到流时第一帧可能还没来，最多等 3 秒。
    for (let waited = 0; !this.video.videoWidth && waited < 3_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!this.video.videoWidth) throw new Error("没有拿到这个窗口的画面，请确认它没有被最小化。");
    return encodePage(this.video, this.video.videoWidth, this.video.videoHeight);
  }

  stop() {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = null;
    const stream = this.stream;
    this.stream = null;
    stream?.getTracks().forEach((track) => track.stop());
    this.video.srcObject = null;
  }
}
