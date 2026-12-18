/**
 * 线上会议回放混音：录音按轨分别归档（麦克风 = 我，系统音频 = 远端），
 * 回放时只放一条就会丢掉另一方的声音。录音结束后用 FFmpeg 把两条音轨
 * 按各自接入会议的偏移对齐、混成一条 m4a，专供播放器使用。
 *
 * 混音只是「回放副本」：不参与转写、精修、说话人分离或导出，原始双轨保持不变。
 */
import { spawn } from "node:child_process";
import { rename, stat, unlink } from "node:fs/promises";

/** 两轨均为人声，混音不做 1/N 衰减（否则整体音量减半），交给限幅器防削波。 */
const MIX_FILTER_TAIL = "amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95[mix]";

function delayFilter(inputIndex, offsetMs, label) {
  const delay = Math.max(0, Math.round(Number(offsetMs) || 0));
  return delay > 0
    ? `[${inputIndex}:a]adelay=delays=${delay}:all=1[${label}]`
    : `[${inputIndex}:a]anull[${label}]`;
}

/**
 * 生成混音命令参数（纯函数，便于单测）。
 * 两轨各自按相对会议起点的偏移延迟，混音时间轴即会议时间轴，
 * 与转写时间戳、点击跳转保持一致。
 */
export function buildMixdownArgs({ microphonePath, systemPath, microphoneOffsetMs = 0, systemOffsetMs = 0, outputPath }) {
  const filter = [
    delayFilter(0, microphoneOffsetMs, "mic"),
    delayFilter(1, systemOffsetMs, "sys"),
    `[mic][sys]${MIX_FILTER_TAIL}`
  ].join(";");
  return [
    "-hide_banner", "-nostdin", "-y",
    "-i", microphonePath,
    "-i", systemPath,
    "-filter_complex", filter,
    "-map", "[mix]",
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
  const partialPath = `${outputPath}.partial`;
  try {
    await runFfmpeg(ffmpegPath, buildMixdownArgs({ ...tracks, outputPath: partialPath }), signal);
    const info = await stat(partialPath);
    if (!info.size) throw new Error("混音结果为空。");
    await rename(partialPath, outputPath);
    return { path: outputPath, byteLength: info.size };
  } catch (error) {
    await unlink(partialPath).catch(() => {});
    throw error;
  }
}
