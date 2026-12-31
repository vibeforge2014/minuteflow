/**
 * 录音时分清谁在说话。界面把声音送来，这里交给独立的低优先级进程判断，结果用来：
 * 给刚识别出的文字贴发言人；告诉界面现在谁在说。
 *
 * 只是增强：没装模型、设备不支持、跟不上或进程退出，都退回原来的逐块比声纹，录音和转写不受影响。
 * 声音只在本机进程之间传递，不落盘。
 */
import { createRequire } from "node:module";
import { constants, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { applyDiarization } from "./diarization.mjs";
import { firstVoiceNumber, SpeakerRoster } from "./live-speakers-core.mjs";
import { nemotronSupported } from "./nemotron-runtime.mjs";

const require = createRequire(import.meta.url);
const workerPath = fileURLToPath(new URL("./live-speakers-worker.mjs", import.meta.url));
/** 文字最多等判断结果这么久。模型每 2 秒判一次，正常等不到这个上限。 */
const LABEL_WAIT_MS = 3_000;
/** 末尾差这么一点没判断到，不值得再等。 */
const COVERAGE_SLACK_MS = 150;
/** 积压超过这么多、连续这么多次，说明设备跟不上。 */
const BACKLOG_LIMIT_MS = 10_000;
const GIVE_UP_AFTER = 3;
const SAMPLE_LIMIT = 16_000 * 5;

let session = null;
/** 会上写过名字、同意记住声音的人。录音还没写完，要等结束后从归档里取声音。 */
const learnLater = new Map();

function toSamples(data) {
  const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  if (bytes.byteLength % 4 !== 0 || bytes.byteLength > SAMPLE_LIMIT * 4) throw new Error("音频格式不正确。");
  // 复制一份：IPC 传来的 Buffer 不保证按 4 字节对齐。
  return new Float32Array(bytes.slice().buffer);
}

function close(target, reason) {
  if (target.closed) return;
  target.closed = true;
  if (reason) console.warn(`[live-speakers] 本场改用逐块标注：${reason}`);
  target.worker.kill();
  target.wake();
  target.onActivity(null);
}

/**
 * 开始判断一条音轨。返回能不能用。
 * @param {{meetingId: string, track: "microphone"|"system", modelPath?: string, transcript?: Array, onActivity: (activity: object|null) => void}} options
 *   transcript：接着录时这场会已有的转写
 *   onActivity：每判完一步通知一次；传 null 表示不再判断
 */
export function startLiveSpeakers({ meetingId, track, modelPath, transcript, onActivity }) {
  stopLiveSpeakers();
  if (!modelPath || !nemotronSupported()) return { available: false };
  const worker = require("electron").utilityProcess.fork(workerPath, [], { serviceName: "minuteflow-live-speakers", stdio: "ignore" });
  const current = {
    meetingId, track, worker, onActivity,
    roster: new SpeakerRoster({ remote: track === "system", after: firstVoiceNumber(transcript, track === "system") }),
    closed: false, strikes: 0, waiting: new Set(),
    wake() {
      for (const check of [...this.waiting]) check();
    }
  };
  session = current;
  worker.once("spawn", () => {
    try {
      setPriority(worker.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // 调不了优先级不影响判断。
    }
  });
  worker.on("message", ({ turns, throughMs, backlogMs }) => {
    if (current.closed) return;
    current.roster.add({ turns, throughMs });
    current.wake();
    const { people } = current.roster;
    const fromMs = Math.min(throughMs, ...turns.map((turn) => turn.startMs));
    onActivity({ meetingId, track, throughMs, people, turns: current.roster.between(fromMs, throughMs).map(({ speakerId, startMs, endMs }) => ({ id: speakerId, startMs, endMs })) });
    current.strikes = backlogMs > BACKLOG_LIMIT_MS ? current.strikes + 1 : 0;
    if (current.strikes >= GIVE_UP_AFTER) close(current, "这台设备跟不上。");
  });
  worker.once("exit", (code) => close(current, `进程退出（代码 ${code ?? "?"}）。`));
  worker.postMessage({ modelPath });
  return { available: true, track };
}

/** 收一段 16 kHz 声音；final 表示录音结束，把剩下的判断完。返回是否还在判断。 */
export function pushLiveSpeakers(meetingId, { samples, atMs, final = false }) {
  if (!session || session.closed || session.meetingId !== meetingId) return { active: false };
  session.worker.postMessage({ samples: toSamples(samples), atMs, final });
  return { active: true };
}

/**
 * 给刚识别出的一块文字贴发言人。segments 用会议时间轴。
 * @returns {Promise<Array|null>} null = 这里没有结果，调用方用原来的办法
 */
export async function labelLiveSpeakers(meetingId, track, segments, timing) {
  const current = session;
  if (!current || current.closed || current.meetingId !== meetingId || current.track !== track || !segments.length) return null;
  const startMs = Math.min(...segments.map((segment) => segment.startMs));
  const endMs = Math.max(...segments.map((segment) => segment.endMs));
  const covered = () => current.closed || current.roster.throughMs >= endMs - COVERAGE_SLACK_MS;
  if (!covered()) {
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        current.waiting.delete(check);
        resolve();
      };
      const check = () => { if (covered()) done(); };
      const timer = setTimeout(done, LABEL_WAIT_MS);
      current.waiting.add(check);
    });
  }
  // 大半没判断到：这一块交给原来的办法。
  if (current.roster.throughMs < (startMs + endMs) / 2) return null;
  const turns = current.roster.between(startMs, endMs);
  if (!turns.length) return segments.map((segment) => ({ ...segment, ...current.roster.fallback }));
  return applyDiarization(segments, turns, { timings: timing ? [timing] : [], partial: current.roster.people.length > 1 });
}

/** 会上给一个人写了名字：之后的话直接用它。remember 表示结束后把声音记进本机声纹簿。 */
export function nameLiveSpeaker(meetingId, { speakerId, name, remember }) {
  if (session?.meetingId === meetingId) session.roster.rename(speakerId, name);
  const people = learnLater.get(meetingId) ?? new Map();
  if (remember) people.set(speakerId, name);
  else people.delete(speakerId);
  learnLater.set(meetingId, people);
}

/** 取出这场会等着记住声音的人，只取一次。 */
export function takeNamedSpeakers(meetingId) {
  const people = [...(learnLater.get(meetingId) ?? [])].map(([speakerId, name]) => ({ speakerId, name }));
  learnLater.delete(meetingId);
  return people;
}

export function stopLiveSpeakers(meetingId) {
  if (!session || (meetingId && session.meetingId !== meetingId)) return;
  close(session);
  session = null;
}
