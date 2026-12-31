/** 录音时分清谁在说话的独立进程：收声音，回「谁从几点说到几点」。由 live-speakers.mjs 拉起。 */
import { SpeakerTimeline } from "./live-speakers-core.mjs";
import { openNemotron } from "./nemotron-runtime.mjs";

let timeline;
let running = false;

async function drain() {
  if (running) return;
  running = true;
  try {
    while (timeline.ready) {
      const result = await timeline.decode();
      process.parentPort.postMessage({ ...result, backlogMs: timeline.backlogMs });
      // 让出一次事件循环，先收下已经送到的声音。
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    running = false;
  }
}

process.parentPort.on("message", ({ data }) => {
  if (data.modelPath) timeline = new SpeakerTimeline(openNemotron(data.modelPath, { threads: 1 }));
  if (data.samples?.length) timeline.accept(data.samples, data.atMs);
  if (data.final) timeline.finish();
  void drain().catch((error) => {
    console.error(error);
    process.exit(1);
  });
});
