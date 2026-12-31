/**
 * 说话人分离的 utilityProcess 入口（由 diarization.mjs 的 diarizeWithSherpa fork）。
 * 整段 pyannote 分段 + 聚类 + 3D-Speaker 嵌入是同步原生推理，34 分钟音频约需
 * 4-5 分钟——放在主进程会把事件循环整个卡住（所有 IPC 挂起、界面假死），因此
 * 全部搬进这个独立进程，主进程只等待结果消息。
 *
 * 协议：parentPort 收到 { id, audioFilePath, ffmpegPath, segmentationModel,
 * embeddingModel, clustering, voiceprintSamples, voiceprintThreshold,
 * voiceprintMargin, transcriptSpans, turnModel }；回 { id, ok: true, turns } 或
 * { id, ok: false, error }。带 transcriptSpans（直播录音的转写区间）时跳过
 * pyannote 检出、改用窗口化声纹聚类。样本向量只在本机进程间传递，不出设备。
 */
import { calibrate, diarize } from "./diarization-run.mjs";

process.parentPort.on("message", (event) => {
  const { id, ...request } = event.data ?? {};
  // 进度帧与结果帧共用 id；父进程按 message.progress 区分，不会误当结果。
  const reportProgress = (progress) => process.parentPort.postMessage({ id, progress });
  const reportUnnamedTurns = (unnamedTurns) => process.parentPort.postMessage({ id, unnamedTurns });
  const run = async () => {
    if (request.live) {
      const { labelLiveSegments } = await import("./live-diarization.mjs");
      const { sessionKey, audio, segments, embeddingModelPath, track, timing } = request.live;
      return labelLiveSegments(sessionKey, Buffer.from(audio), segments, { embeddingModelPath, track, timing });
    }
    if (request.calibration) return calibrate(request.calibration);
    return diarize(request, reportProgress, reportUnnamedTurns);
  };
  run()
    .then((turns) => process.parentPort.postMessage({ id, ok: true, turns }))
    .catch((error) => process.parentPort.postMessage({
      id, ok: false, error: error instanceof Error ? error.message : String(error ?? "说话人分离失败。")
    }));
});
