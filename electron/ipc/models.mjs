/** models:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import { app, dialog, shell } from "electron";
import { stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import {
  deleteModelProfile,
  listModelProfiles,
  saveModelProfile,
  setDefaultModelProfile
} from "../database.mjs";
import { resolveProfile } from "../services/import-profiles.mjs";
import {
  assertEndpointOverrides,
  assertSafeHttpUrl,
  assertSafeLocalExecutablePath,
  resolveProfileCredential
} from "../services/model-profile-guard.mjs";
import { deleteSecret, readSecret, storeSecret } from "../services/secrets.mjs";
import {
  listOllamaModelSizes,
  listRemoteModels,
  testModelProfile
} from "../services/providers.mjs";
import {
  describeLocalModel,
  discoverLocalModels,
  downloadFromUrl,
  downloadModel,
  listDownloadableModels,
  listDownloadedTranscriptionModels,
  hasActiveModelDownloads,
  scanDiarizationModels
} from "../services/local-models.mjs";
import { listImportJobs, wakeImportQueue } from "../services/import-queue.mjs";
import { recordingFiles, activeImportModelStatuses, runtime } from "../app/state.mjs";
import {
  modelPathIdentity,
  profilesUsingModelFile,
  localModelDirectory,
  LOCAL_TRANSCRIPTION_TRANSPORTS,
  resolveLocalTranscriptionProfile
} from "../app/local-transcription.mjs";
import { trustedHandle } from "../app/guards.mjs";
import { loadPreferences } from "../app/preferences.mjs";

export function registerModelsIpc() {
  // models:list — 列出已保存的模型档案（stt/llm/diarization），设置页服务目录调用。
  trustedHandle("models:list", () => listModelProfiles());

  // models:save — 保存模型档案；随附的 API Key 经 secrets.mjs 加密入库，
  // 保存后唤醒可能因缺模型而暂停的导入队列。
  trustedHandle("models:save", (_event, profile, apiKey) => {
    if (typeof profile?.baseUrl === "string" && profile.baseUrl.trim()) {
      assertSafeHttpUrl(profile.baseUrl, "模型服务地址");
      assertEndpointOverrides(profile, profile.baseUrl);
    }
    const executable = profile?.options?.executablePath || profile?.options?.pythonExecutablePath;
    if (executable) assertSafeLocalExecutablePath(executable);
    let secretId = profile.secretId;
    if (apiKey) secretId = storeSecret(apiKey, secretId);
    const saved = saveModelProfile({ ...profile, secretId });
    wakeImportQueue();
    return saved;
  });

  // models:set-default — 把某类档案设为默认档（同类互斥）：未显式选模的任务
  // （快速录音、滚动纪要、说话人分离）都走默认档；保存该类第一条档案时自动成为默认。
  trustedHandle("models:set-default", (_event, kind, id) => {
    if (!["stt", "llm", "diarization"].includes(kind) || typeof id !== "string") {
      throw new Error("默认档参数无效。");
    }
    return setDefaultModelProfile(kind, id);
  });

  // models:delete — 删除档案并清理其凭据；删的是默认档时同类自动补位。
  trustedHandle("models:delete", (_event, id) => {
    if (typeof id !== "string" || !id) throw new Error("档案参数无效。");
    const profiles = listModelProfiles();
    const target = profiles.find((profile) => profile.id === id);
    if (!target) throw new Error("档案不存在，无法删除。");
    if (recordingFiles.size && target.kind !== "llm") throw new Error("录音进行中，请结束录音后再删除此配置。");
    const inUse = listImportJobs().some((job) => {
      if (!activeImportModelStatuses.has(job.status)) return false;
      if (target.kind === "llm" && job.autoSummarize === false) return false;
      if (target.kind === "diarization" && job.diarizationEnabled === false) return false;
      const chosenId = target.kind === "stt" ? job.sttProfileId : target.kind === "llm" ? job.llmProfileId : undefined;
      return resolveProfile(profiles, target.kind, chosenId)?.id === id;
    });
    if (inUse) throw new Error("音频导入任务正在使用此配置，请等待完成或停止任务后再删除。");
    const deleted = deleteModelProfile(id);
    if (deleted.secretId && !profiles.some((profile) => profile.id !== id && profile.secretId === deleted.secretId)) {
      deleteSecret(deleted.secretId);
    }
    wakeImportQueue();
    return deleted;
  });

  // models:test — 测试模型连通性/本地就绪度，设置页"测试"按钮调用。
  trustedHandle("models:test", async (_event, profile, apiKey) => {
    // 渲染层可构造任意 profile；先校验地址、可执行路径与密钥归属，再允许出网/启动进程。
    const executable = profile?.options?.executablePath || profile?.options?.pythonExecutablePath;
    if (executable) assertSafeLocalExecutablePath(executable);
    const credential = resolveProfileCredential(profile, apiKey, listModelProfiles());
    const key = credential.useStoredSecret ? readSecret(profile.secretId) : credential.apiKey;
    const resolved = LOCAL_TRANSCRIPTION_TRANSPORTS.includes(profile.transport)
      ? await resolveLocalTranscriptionProfile(profile, { persist: false })
      : profile;
    return testModelProfile(resolved, key);
  });

  // models:list-models — 拉取在线服务的可用模型列表，设置页模型下拉调用；
  // 未保存密钥时自动回退到已存密钥，原生协议返回 null 由渲染层退回静态建议。
  // Ollama 额外带回每个模型的磁盘体积（/api/tags，尽力而为），渲染层据此按内存标注适配建议。
  trustedHandle("models:list-models", async (_event, profile, apiKey) => {
    const credential = resolveProfileCredential(profile, apiKey, listModelProfiles());
    const key = credential.useStoredSecret ? readSecret(profile.secretId) : credential.apiKey;
    const models = await listRemoteModels(profile, key);
    if (profile?.transport !== "ollama") return { models };
    const sizes = await listOllamaModelSizes(profile);
    return Object.keys(sizes).length ? { models, sizes } : { models };
  });

  // models:delete-secret — 删除指定凭据（删除/切换档案时调用，避免密钥残留）。
  trustedHandle("models:delete-secret", (_event, secretId) => deleteSecret(secretId));

  // 模型发现也读取正式版下载目录，供使用独立 userData 的开发版复用。
  // 下载和删除仍以 localModelDirectory() 为准。
  trustedHandle("models:scan-local", async () => discoverLocalModels({
    modelDirectory: localModelDirectory(),
    roots: [
      ...(!app.isPackaged ? [path.join(app.getPath("appData"), "MinuteFlow", "models", "whisper")] : []),
      app.getPath("downloads"),
      path.join(homedir(), ".cache", "whisper"),
      path.join(homedir(), ".cache", "huggingface", "hub")
    ]
  }));

  // models:choose-local — 打开文件选择器手动指定模型文件（.pt/.bin/.gguf），
  // 手动路径兜底入口（默认流程优先自动发现与下载）。kind 为 "diarization" 时
  // 选择说话人分离/声纹 .onnx 模型文件。
  trustedHandle("models:choose-local", async (_event, kind) => {
    const isDiarization = kind === "diarization";
    const result = await dialog.showOpenDialog(runtime.mainWindow, {
      title: isDiarization ? "选择说话人分离或声纹模型" : "选择本地 Whisper 模型",
      properties: ["openFile"],
      filters: isDiarization
        ? [
            { name: "ONNX 模型", extensions: ["onnx"] },
            { name: "所有文件", extensions: ["*"] }
          ]
        : [
            { name: "Whisper 模型", extensions: ["pt", "bin", "gguf"] },
            { name: "所有文件", extensions: ["*"] }
          ]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const filePath = result.filePaths[0];
    const fileStat = await stat(filePath);
    if (isDiarization) {
      return { path: filePath, name: path.basename(filePath), format: "ONNX", engine: "diarization", sizeBytes: fileStat.size };
    }
    const model = describeLocalModel(filePath, fileStat.size);
    if (!model) throw new Error("暂不支持该模型格式，请选择 .pt、.bin 或 .gguf 文件。");
    return model;
  });

  // models:scan-diarization — 扫描常见目录发现已有的说话人分离/声纹 ONNX 模型，
  // 声纹识别设置的「检测本机」入口调用（与 Whisper 扫描同一批根目录）。
  trustedHandle("models:scan-diarization", () => scanDiarizationModels({
    modelDirectory: localModelDirectory(),
    roots: [
      app.getPath("downloads"),
      path.join(homedir(), "Downloads"),
      path.join(homedir(), ".cache", "sherpa-onnx")
    ]
  }));

  // models:catalog — 列出可下载模型目录及其本机安装状态，设置页下载列表调用。
  trustedHandle("models:catalog", () => listDownloadableModels(localModelDirectory()));

  trustedHandle("models:downloaded", async () => {
    const models = await listDownloadedTranscriptionModels(localModelDirectory());
    const profiles = listModelProfiles();
    return models.map((model) => ({ ...model, usedBy: profilesUsingModelFile(model.path, profiles).map((profile) => profile.name) }));
  });

  trustedHandle("models:trash-downloaded", async (_event, file) => {
    if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("模型文件无效。");
    const modelDirectory = localModelDirectory();
    const models = await listDownloadedTranscriptionModels(modelDirectory);
    const model = models.find((item) => item.path === file);
    const realUserData = realpathSync(app.getPath("userData"));
    const expected = path.resolve(realUserData, path.relative(app.getPath("userData"), file));
    if (!model || modelPathIdentity(file) !== expected) throw new Error("只能移除 MinuteFlow 下载的转录模型。");
    if (profilesUsingModelFile(file, listModelProfiles()).length) {
      throw new Error("有配置正在使用此模型。请先更换模型或删除对应配置。");
    }
    if (hasActiveModelDownloads()) throw new Error("正在下载模型，请等待下载完成后再移除。");
    await shell.trashItem(file);
  });

  // models:download — 下载模型到应用托管目录，进度经 models:download-progress 事件推送回渲染层。
  // 下载源取自偏好（官方 / 镜像 / 自定义），单源失败时由服务层自动回退其余预设源。
  trustedHandle("models:download", async (event, modelId) => {
    const preferences = await loadPreferences();
    return downloadModel(
      modelId,
      localModelDirectory(),
      (progress) => {
        // Guard against the window closing mid-download: sending to a destroyed
        // webContents throws "Object has been destroyed" and aborts the download.
        if (!event.sender.isDestroyed()) event.sender.send("models:download-progress", progress);
      },
      {
        sourceKind: preferences.modelDownloadSourceKind,
        customBase: preferences.modelDownloadCustomBase
      }
    );
  });

  // models:download-url — 从用户粘贴的直链下载模型（无官方摘要，不做完整性校验），
  // 进度同样经 models:download-progress 推送（modelId 为 custom:<文件名>）。
  trustedHandle("models:download-url", (event, url) => downloadFromUrl(
    url,
    localModelDirectory(),
    (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send("models:download-progress", progress);
    }
  ));
}
