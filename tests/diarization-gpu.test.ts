import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { writeFile, unlink } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  diarizeWithSherpa,
  extractVoiceprintEmbedding,
  resolveDiarizationComputePlan,
  resolveDiarizationGpuScriptPath
} from "../electron/services/diarization.mjs";
import { detectDiarizationGpuRuntime } from "../electron/services/local-models.mjs";

describe("resolveDiarizationComputePlan", () => {
  const mpsRuntime = { pythonPath: "/usr/bin/python3", device: "mps", gpuReady: true };
  const cudaRuntime = { pythonPath: "python.exe", device: "cuda", gpuReady: true };
  const cpuRuntime = { pythonPath: "/usr/bin/python3", device: "cpu", gpuReady: false };
  const noPython = { pythonPath: "", device: undefined, gpuReady: false };

  it("auto 模式检测到 MPS/CUDA 时优先走 GPU 且允许自动回退 CPU", () => {
    expect(resolveDiarizationComputePlan("auto", mpsRuntime)).toEqual({
      backend: "gpu",
      device: "mps",
      pythonPath: "/usr/bin/python3",
      fallbackToCpu: true
    });
    expect(resolveDiarizationComputePlan(undefined, cudaRuntime)).toEqual({
      backend: "gpu",
      device: "cuda",
      pythonPath: "python.exe",
      fallbackToCpu: true
    });
  });

  it("auto 模式无可用 GPU 时静默回退内置 CPU", () => {
    expect(resolveDiarizationComputePlan("auto", cpuRuntime)).toEqual({
      backend: "cpu",
      fallbackToCpu: false
    });
    expect(resolveDiarizationComputePlan("auto", noPython)).toEqual({
      backend: "cpu",
      fallbackToCpu: false
    });
  });

  it("cpu 模式即使本机有 GPU 也强制走内置 CPU", () => {
    expect(resolveDiarizationComputePlan("cpu", mpsRuntime)).toEqual({
      backend: "cpu",
      fallbackToCpu: false
    });
  });

  it("gpu 模式有 GPU 时不静默降级，无 GPU 时抛出明确可执行提示", () => {
    expect(resolveDiarizationComputePlan("gpu", mpsRuntime)).toEqual({
      backend: "gpu",
      device: "mps",
      pythonPath: "/usr/bin/python3",
      fallbackToCpu: false
    });
    expect(() => resolveDiarizationComputePlan("gpu", cpuRuntime)).toThrow(/pip install torch numpy/);
    expect(() => resolveDiarizationComputePlan("gpu", noPython)).toThrow(/GPU 加速/);
  });
});

describe("diarization-gpu.py 脚本与本机端到端", () => {
  it("GPU 脚本存在且 Python 语法校验通过", () => {
    const scriptPath = resolveDiarizationGpuScriptPath();
    expect(existsSync(scriptPath)).toBe(true);
    expect(path.basename(scriptPath)).toBe("diarization-gpu.py");
    try {
      execFileSync("python3", ["-m", "py_compile", scriptPath], { stdio: "pipe" });
    } catch (error) {
      // 无 python3 的极简环境跳过语法编译，仅断言文件存在
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  });

  it("在本机具备 PyTorch GPU 与声纹模型时可端到端跑通 GPU 声纹提取与分离", async () => {
    const runtime = await detectDiarizationGpuRuntime();
    const modelDir = path.join(os.homedir(), "Library/Application Support/MinuteFlow/models/whisper");
    const segModel = path.join(modelDir, "sherpa-onnx-pyannote-segmentation-3-0-int8.onnx");
    const embModel = path.join(modelDir, "3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx");
    if (!runtime.gpuReady || !existsSync(segModel) || !existsSync(embModel)) {
      return;
    }

    // 构造 6 秒 16kHz 单声道 PCM16 WAV（避免依赖外部测试音频）
    const sr = 16000;
    const totalSamples = sr * 6;
    const pcm = Buffer.alloc(totalSamples * 2);
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sr;
      const val = Math.max(-1, Math.min(1, 0.22 * (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 540 * t))));
      pcm.writeInt16LE(Math.round(val * 32767), i * 2);
    }
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sr, 24);
    header.writeUInt32LE(sr * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcm.length, 40);
    const wavPath = path.join(os.tmpdir(), `mf-gpu-diar-${Date.now()}.wav`);
    await writeFile(wavPath, Buffer.concat([header, pcm]));

    const profile = {
      id: "diar-gpu-test",
      kind: "diarization",
      options: {
        segmentationModelPath: segModel,
        embeddingModelPath: embModel,
        computeMode: "gpu"
      }
    };

    try {
      const emb = await extractVoiceprintEmbedding(profile, wavPath, [{ startMs: 0, endMs: 4000 }]);
      expect(emb).toBeInstanceOf(Float32Array);
      expect(emb.length).toBe(192);

      const phases: string[] = [];
      const turns = await diarizeWithSherpa(profile, wavPath, {
        onProgress: (p: { phase: string }) => phases.push(p.phase),
        voiceprints: [{ modelKey: path.basename(embModel).toLowerCase(), name: "测试说话人", embedding: emb }]
      });
      expect(phases).toContain("preparing");
      expect(phases).toContain("loading");
      expect(phases).toContain("analyzing");
      expect(Array.isArray(turns)).toBe(true);
      if (turns.length > 0) {
        expect(turns[0].speakerName).toBe("测试说话人");
      }

      // 回归校验：非 16kHz 音频（如 MP3/M4A 或 44.1kHz WAV）需经 FFmpeg 生成临时 WAV；
      // 必须 await matchMergedTurnsWithGpu 完成后再删除临时文件，避免声纹簿匹配读不到 WAV。
      const sr44 = 44100;
      const samples44 = sr44 * 4;
      const pcm44 = Buffer.alloc(samples44 * 2);
      for (let i = 0; i < samples44; i++) {
        const t = i / sr44;
        const val = Math.max(-1, Math.min(1, 0.22 * (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 540 * t))));
        pcm44.writeInt16LE(Math.round(val * 32767), i * 2);
      }
      const header44 = Buffer.alloc(44);
      header44.write("RIFF", 0);
      header44.writeUInt32LE(36 + pcm44.length, 4);
      header44.write("WAVEfmt ", 8);
      header44.writeUInt32LE(16, 16);
      header44.writeUInt16LE(1, 20);
      header44.writeUInt16LE(1, 22);
      header44.writeUInt32LE(sr44, 24);
      header44.writeUInt32LE(sr44 * 2, 28);
      header44.writeUInt16LE(2, 32);
      header44.writeUInt16LE(16, 34);
      header44.write("data", 36);
      header44.writeUInt32LE(pcm44.length, 40);
      const wav44Path = path.join(os.tmpdir(), `mf-gpu-diar-44k-${Date.now()}.wav`);
      await writeFile(wav44Path, Buffer.concat([header44, pcm44]));
      try {
        const transcodeTurns = await diarizeWithSherpa(profile, wav44Path, {
          transcriptSpans: [{ startMs: 0, endMs: 4000 }],
          voiceprints: [{ modelKey: path.basename(embModel).toLowerCase(), name: "测试说话人", embedding: emb }]
        });
        expect(transcodeTurns.length).toBeGreaterThan(0);
        expect(transcodeTurns[0].speakerName).toBe("测试说话人");
      } finally {
        await unlink(wav44Path).catch(() => {});
      }
    } finally {
      await unlink(wavPath).catch(() => {});
    }
  }, 30_000);
});
