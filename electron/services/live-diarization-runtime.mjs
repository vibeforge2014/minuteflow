import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const workerPath = fileURLToPath(new URL("./diarization-worker.mjs", import.meta.url));
const sessions = new Map();
const LABEL_TIMEOUT_MS = 6_000;

/** 每个录音会话独立复用本地模型与声纹簇，推理失败时按原轨道标签继续转写。 */
export function startLiveDiarization(meetingId, recordingId) {
  stopLiveDiarization(meetingId);
  let child;
  let nextId = 0;
  let stopped = false;
  const pending = new Map();

  const finish = (id, segments) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(segments);
  };

  const release = (worker, exited = false) => {
    if (child !== worker) return;
    child = undefined;
    for (const id of pending.keys()) finish(id, null);
    if (!exited) worker?.kill();
  };

  const ensureWorker = () => {
    if (child) return child;
    const worker = require("electron").utilityProcess.fork(workerPath, [], {
      serviceName: "minuteflow-live-diarization", stdio: "ignore"
    });
    child = worker;
    worker.on("message", ({ id, ok, turns }) => {
      if (child === worker) finish(id, ok ? turns : null);
    });
    worker.once("exit", () => release(worker, true));
    return worker;
  };

  sessions.set(meetingId, {
    recordingId,
    /** 每条音轨各自积累质心：线上会议的远端簇不会和本机麦克风互相污染。 */
    label(audio, segments, embeddingModelPath, track = "microphone", timing = null) {
      if (stopped) return Promise.resolve(null);
      const worker = ensureWorker();
      const id = ++nextId;
      return new Promise((resolve) => {
        const timer = setTimeout(() => release(worker), LABEL_TIMEOUT_MS);
        pending.set(id, { timer, resolve });
        try {
          worker.postMessage({ id, live: { sessionKey: `${meetingId}:${track}`, audio, segments, embeddingModelPath, track, timing } });
        } catch {
          release(worker);
        }
      });
    },
    stop() {
      stopped = true;
      release(child);
    }
  });
}

export function getLiveDiarizationSession(meetingId) {
  return sessions.get(meetingId);
}

export function stopLiveDiarization(meetingId, recordingId) {
  const session = sessions.get(meetingId);
  if (!session || recordingId && session.recordingId !== recordingId) return;
  session.stop();
  sessions.delete(meetingId);
}

export function stopAllLiveDiarization() {
  for (const meetingId of sessions.keys()) stopLiveDiarization(meetingId);
}
