/**
 * 线上会议回放混音：录音按轨分别归档（麦克风 = 我，系统音频 = 远端），
 * 回放时只放一条就会丢掉另一方的声音。录音结束后用 FFmpeg 把两条音轨
 * 按各自接入会议的偏移对齐、混成一条 m4a，专供播放器使用。
 *
 * 混音只是「回放副本」：不参与转写、精修、说话人分离或导出，原始双轨保持不变。
 */
import { spawn } from "node:child_process";
import { rename, stat, unlink } from "node:fs/promises";

/** 回放混音资产 id：录音会话 id + 固定后缀，须能通过 minuteflow-media 协议的 id 校验。 */
export function mixdownAssetId(sessionId) {
  return `${sessionId}:mixed`;
}

/*
 * 滤镜只用 FFmpeg 4.1 就有的选项：Windows/Linux 打包的是 2018 年的 4.1 构建，
 * 不支持 adelay 的 all=、amix 的 normalize= 等后来才加的参数。
 * - 先转单声道再延迟，adelay 只需一个声道的延迟值；
 * - 两轨都 apad 补静音成无限长，amix 全程按固定 1/2 缩放（不会在短轨结束时音量跳变），
 *   再 volume=2 还原成两轨直接相加，限幅器防削波；最终时长由 -t（会议时长）截断。
 */
const MIX_FILTER_TAIL = "amix=inputs=2:duration=shortest,volume=2,alimiter=limit=0.95[mix]";

function trackFilter(inputIndex, offsetMs, label) {
  const delay = Math.max(0, Math.round(Number(offsetMs) || 0));
  const steps = ["aformat=channel_layouts=mono", ...(delay > 0 ? [`adelay=${delay}`] : []), "apad"];
  return `[${inputIndex}:a]${steps.join(",")}[${label}]`;
}

/**
 * 生成混音命令参数（纯函数，便于单测）。
 * 两轨各自按相对会议起点的偏移延迟，混音时间轴即会议时间轴，
 * 与转写时间戳、点击跳转保持一致。
 */
export function buildMixdownArgs({ microphonePath, systemPath, microphoneOffsetMs = 0, systemOffsetMs = 0, durationMs, outputPath }) {
  const durationSeconds = Math.max(0.1, (Number(durationMs) || 0) / 1000);
  const filter = [
    trackFilter(0, microphoneOffsetMs, "mic"),
    trackFilter(1, systemOffsetMs, "sys"),
    `[mic][sys]${MIX_FILTER_TAIL}`
  ].join(";");
  return [
    "-hide_banner", "-nostdin", "-y",
    "-i", microphonePath,
    "-i", systemPath,
    "-filter_complex", filter,
    "-map", "[mix]",
    "-t", durationSeconds.toFixed(3),
    "-vn", "-ac", "1", "-ar", "48000",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    "-f", "mp4",
    outputPath
  ];
}

/**
 * 整场回放混音的命令参数（纯函数）：一场会议分多次录时，把每份录音按它在会议时间轴上的
 * 起点延迟后叠在一起，得到一条与转写时间戳一致的完整回放。写法与双轨混音相同：
 * 各路补静音成无限长，amix 全程按固定 1/N 缩放，再 volume=N 还原，最终由 -t 截断。
 * @param {{inputs: Array<{path: string, offsetMs: number}>, durationMs: number, outputPath: string}} options
 */
export function buildTimelineMixArgs({ inputs, durationMs, outputPath }) {
  const durationSeconds = Math.max(0.1, (Number(durationMs) || 0) / 1000);
  const labels = inputs.map((_, index) => `t${index}`);
  const filter = [
    ...inputs.map((input, index) => trackFilter(index, input.offsetMs, labels[index])),
    `${labels.map((label) => `[${label}]`).join("")}amix=inputs=${inputs.length}:duration=shortest,volume=${inputs.length},alimiter=limit=0.95[mix]`
  ].join(";");
  return [
    "-hide_banner", "-nostdin", "-y",
    ...inputs.flatMap((input) => ["-i", input.path]),
    "-filter_complex", filter,
    "-map", "[mix]",
    "-t", durationSeconds.toFixed(3),
    "-vn", "-ac", "1", "-ar", "48000",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    "-f", "mp4",
    outputPath
  ];
}

function runFfmpeg(executable, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason ?? new Error("已取消。"));
      else if (code === 0) resolve();
      else reject(new Error(`FFmpeg 退出码 ${code}：${stderr.slice(-400)}`));
    });
  });
}

/**
 * 生成混音文件：先写 .partial 再改名，中途失败或取消不会留下半截「可播放」文件。
 * @returns {Promise<{path: string, byteLength: number}>}
 */
export async function createRecordingMixdown({ ffmpegPath, outputPath, signal, ...tracks }) {
  return writeMix(ffmpegPath, outputPath, signal, (partialPath) => buildMixdownArgs({ ...tracks, outputPath: partialPath }));
}

/** 生成整场回放混音文件（见 buildTimelineMixArgs）。 */
export async function createTimelineMix({ ffmpegPath, outputPath, signal, inputs, durationMs }) {
  return writeMix(ffmpegPath, outputPath, signal, (partialPath) => buildTimelineMixArgs({ inputs, durationMs, outputPath: partialPath }));
}

async function writeMix(ffmpegPath, outputPath, signal, argsFor) {
  const partialPath = `${outputPath}.partial`;
  try {
    await runFfmpeg(ffmpegPath, argsFor(partialPath), signal);
    const info = await stat(partialPath);
    if (!info.size) throw new Error("混音结果为空。");
    await rename(partialPath, outputPath);
    return { path: outputPath, byteLength: info.size };
  } catch (error) {
    await unlink(partialPath).catch(() => {});
    throw error;
  }
}

// MARK: 旧会议补混音 —— 0.1.67 之前录的会议没有记下系统音轨的接入偏移。

/** 推算偏移允许的误差：MediaRecorder 收尾 flush、编码帧边界带来的毫秒级出入。 */
const OFFSET_TOLERANCE_MS = 1_500;

/** 从 FFmpeg 解码日志里取最后一个 time=（WebM 录音没有时长元数据，只能解码一遍）。 */
export function parseDecodedDurationMs(stderr) {
  const matches = [...String(stderr).matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  const last = matches.at(-1);
  if (!last) return null;
  const ms = Math.round((Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 1000);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** 完整解码一遍取真实时长（毫秒）；失败返回 null。 */
export async function probeDecodedDurationMs(ffmpegPath, filePath, signal) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, ["-hide_banner", "-nostdin", "-i", filePath, "-vn", "-f", "null", "-"], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      resolve(code === 0 && !signal?.aborted ? parseDecodedDurationMs(stderr) : null);
    });
  });
}

/**
 * 旧会议推算系统音轨的接入偏移（纯函数，便于单测）。
 * 两条音轨都在点「停止」那一刻结束、麦克风轨从会议 0 秒开始，
 * 所以 偏移 = 麦克风时长 − 系统音轨时长。
 * 系统音频中途关过或断过时，文件比真实时间轴短，推算出的偏移会偏大；
 * 用系统轨最早一段转写的开始时间校验：它不可能早于系统音轨开始录音的时刻。
 * @returns {number|null} 可信时返回偏移毫秒，否则 null（不补混音，避免错位）
 */
export function estimateLegacySystemOffsetMs({ microphoneDurationMs, systemDurationMs, firstSystemSegmentStartMs }) {
  if (!(microphoneDurationMs > 0) || !(systemDurationMs > 0)) return null;
  const raw = microphoneDurationMs - systemDurationMs;
  if (raw < -OFFSET_TOLERANCE_MS) return null;
  const offsetMs = Math.max(0, raw);
  if (Number.isFinite(firstSystemSegmentStartMs) && firstSystemSegmentStartMs < offsetMs - OFFSET_TOLERANCE_MS) {
    return null;
  }
  return offsetMs;
}
