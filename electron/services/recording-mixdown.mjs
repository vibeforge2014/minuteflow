/**
 * 线上会议回放混音：录音按轨分别归档（麦克风 = 我，系统音频 = 远端），
 * 回放时只放一条就会丢掉另一方的声音。录音结束后用 FFmpeg 把两条音轨
 * 按各自接入会议的偏移对齐、混成一条 m4a，专供播放器使用。
 *
 * 混音只是「回放副本」：不参与转写、精修、说话人分离或导出，原始双轨保持不变。
 */
import { spawn } from "node:child_process";
import { rename, stat, unlink } from "node:fs/promises";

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
