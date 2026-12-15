#!/usr/bin/env node
/**
 * 下载评测用的本机识别模型到 eval/asr/.cache/models/<id>/（不入库）。
 * 模型清单、仓库与 sha256 都取自应用内置目录 shared/local-asr-models.json，
 * 与用户在应用里下载到的是同一份文件；校验不过的文件不会落盘。
 *
 * Whisper（ggml-*）模型走应用自己的下载器（同样 sha256 校验），落在 eval/asr/.cache/models/whisper/。
 *
 * 用法：node scripts/asr-eval/fetch-model.mjs <模型 id> [--mirror]
 *   --mirror  使用 hf-mirror.com（国内网络）
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { buildModelDownloadUrl, downloadModel, listDownloadableModels } from "../../electron/services/local-models.mjs";
import { DEFAULT_MODEL_ROOT } from "./engines.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const modelId = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const base = process.argv.includes("--mirror") ? "https://hf-mirror.com" : "https://huggingface.co";

async function sha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function main() {
  const catalog = JSON.parse(await readFile(path.join(root, "shared/local-asr-models.json"), "utf8"));
  const model = catalog.find((item) => item.id === modelId);
  const whisperDirectory = path.join(DEFAULT_MODEL_ROOT, "whisper");
  const whisperModels = (await listDownloadableModels(whisperDirectory)).filter((item) => item.engine === "whisper-cpp");
  const whisper = whisperModels.find((item) => item.id === modelId);
  if (whisper) {
    process.stdout.write(`↓ ${whisper.fileName}（${(whisper.sizeBytes / 1e6).toFixed(0)} MB）\n`);
    let lastPercent = -10;
    await downloadModel(whisper.id, whisperDirectory, (progress) => {
      const ratio = progress?.totalBytes ? progress.downloadedBytes / progress.totalBytes : 0;
      const percent = Math.floor(ratio * 10) * 10;
      if (percent > lastPercent) {
        lastPercent = percent;
        process.stdout.write(`  ${percent}%\n`);
      }
    }, { sourceKind: process.argv.includes("--mirror") ? "mirror" : "official" });
    process.stdout.write(`模型已就绪：${path.relative(root, path.join(whisperDirectory, whisper.fileName))}\n`);
    return;
  }
  if (!model) {
    const all = [...catalog, ...whisperModels];
    process.stdout.write(`可下载的模型：\n${all.map((item) => `  ${item.id}  ${(item.sizeBytes / 1e6).toFixed(0)} MB  ${item.name ?? item.fileName}`).join("\n")}\n`);
    process.exitCode = modelId ? 1 : 0;
    return;
  }
  const directory = path.join(DEFAULT_MODEL_ROOT, model.id);
  await mkdir(directory, { recursive: true });
  for (const file of model.files) {
    const target = path.join(directory, file.fileName);
    if (await access(target).then(() => true, () => false) && await sha256(target) === file.digest) {
      process.stdout.write(`· ${file.fileName} 已存在且校验通过\n`);
      continue;
    }
    const url = buildModelDownloadUrl({ ...file, repo: model.repo }, base);
    process.stdout.write(`↓ ${file.fileName}（${(file.sizeBytes / 1e6).toFixed(1)} MB）\n`);
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok || !response.body) throw new Error(`下载失败 ${response.status}：${url}`);
    const partial = `${target}.partial`;
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    const digest = await sha256(partial);
    if (digest !== file.digest) {
      await rm(partial, { force: true });
      throw new Error(`${file.fileName} 校验失败（期望 ${file.digest}，实际 ${digest}）`);
    }
    await rename(partial, target);
  }
  process.stdout.write(`模型已就绪：${path.relative(root, directory)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
