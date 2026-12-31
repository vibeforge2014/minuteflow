const { contextBridge, ipcRenderer, webUtils } = require("electron");

// ipcRenderer.invoke 会把主进程抛出的错误包装成 "Error invoking remote method 'x': <原因>"，
// 渲染层（尤其设置页的错误反馈）只需要真实原因，这里统一剥掉包装。
const invoke = async (channel, ...args) => {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ""));
  }
};

contextBridge.exposeInMainWorld("meetingAPI", {
  meetings: {
    list: (query = "", includeDeleted = false) => invoke("meetings:list", query, includeDeleted),
    get: (id) => invoke("meetings:get", id),
    create: (input) => invoke("meetings:create", input),
    save: (meeting) => invoke("meetings:save", meeting),
    delete: (id) => invoke("meetings:delete", id),
    restore: (id) => invoke("meetings:restore", id),
    setTopic: (id, topicId) => invoke("meetings:set-topic", id, topicId),
    openItems: (id) => invoke("meetings:open-items", id)
  },
  topics: {
    list: () => invoke("topics:list"),
    create: (input) => invoke("topics:create", input),
    update: (id, input) => invoke("topics:update", id, input),
    delete: (id) => invoke("topics:delete", id)
  },
  vocabulary: {
    learn: (payload) => invoke("vocabulary:learn", payload),
    list: (topicId) => invoke("vocabulary:list", topicId),
    counts: () => invoke("vocabulary:counts"),
    forget: (ids) => invoke("vocabulary:forget", ids)
  },
  voiceprints: {
    list: () => invoke("voiceprints:list"),
    enroll: (payload) => invoke("voiceprints:enroll", payload),
    rename: (fromName, toName) => invoke("voiceprints:rename", fromName, toName),
    forget: (name) => invoke("voiceprints:forget", name)
  },
  recordings: {
    start: (meetingId) => invoke("recordings:start", meetingId),
    append: (payload) => invoke("recordings:append", payload),
    stop: (payload) => invoke("recordings:stop", payload),
    abort: (payload) => invoke("recordings:abort", payload),
    open: (meetingId) => invoke("recordings:open", meetingId),
    assets: (meetingId) => invoke("recordings:assets", meetingId),
    waveform: (assetId) => invoke("recordings:waveform", assetId),
    refineStatus: (meetingId) => invoke("recordings:refine-status", meetingId),
    onRefineState: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("recordings:refine-state", listener);
      return () => ipcRenderer.removeListener("recordings:refine-state", listener);
    },
    onWriteError: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("recordings:write-error", listener);
      return () => ipcRenderer.removeListener("recordings:write-error", listener);
    },
    onAssetsUpdated: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("recordings:assets-updated", listener);
      return () => ipcRenderer.removeListener("recordings:assets-updated", listener);
    }
  },
  transcription: {
    processChunk: (payload) => invoke("transcription:chunk", payload),
    startPreview: (payload) => invoke("transcription:preview-start", payload),
    preview: (payload) => invoke("transcription:preview", payload),
    startSpeakers: (payload) => invoke("transcription:speakers-start", payload),
    pushSpeakers: (payload) => invoke("transcription:speakers", payload),
    nameSpeaker: (payload) => invoke("transcription:name-speaker", payload),
    onSpeakerActivity: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("transcription:speaker-activity", listener);
      return () => ipcRenderer.removeListener("transcription:speaker-activity", listener);
    },
    correct: (payload) => invoke("transcription:correct", payload),
    retranscribeSegment: (payload) => invoke("transcription:retranscribe-segment", payload)
  },
  pages: {
    list: (meetingId) => invoke("pages:list", meetingId),
    sources: () => invoke("pages:sources"),
    capture: (meetingId, active) => invoke("pages:capture", meetingId, active),
    add: (input) => invoke("pages:add", input),
    delete: (pageId) => invoke("pages:delete", pageId),
    readImage: (pageId, profileId) => invoke("pages:read-image", pageId, profileId),
    cancelReading: (pageId) => invoke("pages:cancel-reading", pageId),
    testImageInput: (profileId) => invoke("pages:test-image-input", profileId),
    search: (query) => invoke("pages:search", query)
  },
  summary: {
    generate: (payload, onOutput) => {
      if (typeof onOutput !== "function") return invoke("summary:generate", payload);
      const listener = (_event, meetingId) => {
        if (meetingId === payload.meetingId) onOutput();
      };
      ipcRenderer.on("summary:output", listener);
      return invoke("summary:generate", payload)
        .finally(() => ipcRenderer.removeListener("summary:output", listener));
    },
    refineKeyPoints: (payload) => invoke("summary:refine-key-points", payload),
    generateVisual: (payload) => invoke("summary:generate-visual", payload),
    regenerateSection: (payload) => invoke("summary:regenerate-section", payload),
    edit: (payload) => invoke("summary:edit", payload),
    rephrase: (payload) => invoke("summary:rephrase", payload),
    revisions: (meetingId) => invoke("summary:revisions", meetingId),
    cancel: (meetingId) => invoke("summary:cancel", meetingId)
  },
  chat: {
    // 流式问答：传入 onDelta 时生成 streamId 并订阅 chat:delta 增量（按 id 过滤），
    // invoke 结束（成功/失败）后注销监听；不传 onDelta 则保持一次性返回。
    // streamId 也可由渲染层预先给出：这样「停止回答」能按同一个 id 中止主进程请求。
    send: (question, history, context, onDelta, profileId, streamId) => {
      if (typeof onDelta !== "function") {
        return invoke("chat:send", { question, history, context, profileId, streamId });
      }
      const id = typeof streamId === "string" && streamId
        ? streamId
        : (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
          ? globalThis.crypto.randomUUID()
          : `chat-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const listener = (_event, payload) => {
        if (payload?.id === id) onDelta({ content: payload.content, reasoning: payload.reasoning });
      };
      ipcRenderer.on("chat:delta", listener);
      return invoke("chat:send", { streamId: id, question, history, context, profileId })
        .finally(() => ipcRenderer.removeListener("chat:delta", listener));
    },
    // 跨会议问答：增量里除了文字，还有「正在做什么」、读过的会议和引用来源。
    askLibrary: (input, onDelta) => {
      const listener = (_event, payload) => {
        if (payload?.id !== input.streamId) return;
        const { id: _id, ...delta } = payload;
        onDelta(delta);
      };
      ipcRenderer.on("chat:delta", listener);
      return invoke("chat:ask-library", input)
        .finally(() => ipcRenderer.removeListener("chat:delta", listener));
    },
    cancel: (streamId) => invoke("chat:cancel", streamId)
  },
  models: {
    list: () => invoke("models:list"),
    save: (profile, apiKey) => invoke("models:save", profile, apiKey),
    setDefault: (kind, id) => invoke("models:set-default", kind, id),
    delete: (id) => invoke("models:delete", id),
    test: (profile, apiKey) => invoke("models:test", profile, apiKey),
    listModels: (profile, apiKey) => invoke("models:list-models", profile, apiKey),
    deleteSecret: (secretId) => invoke("models:delete-secret", secretId),
    scanLocal: () => invoke("models:scan-local"),
    scanDiarization: () => invoke("models:scan-diarization"),
    chooseLocal: (kind) => invoke("models:choose-local", kind),
    catalog: () => invoke("models:catalog"),
    downloaded: () => invoke("models:downloaded"),
    trashDownloaded: (file) => invoke("models:trash-downloaded", file),
    download: (modelId) => invoke("models:download", modelId),
    downloadFromUrl: (url) => invoke("models:download-url", url),
    onDownloadProgress: (callback) => {
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on("models:download-progress", listener);
      return () => ipcRenderer.removeListener("models:download-progress", listener);
    }
  },
  notes: {
    importMarkdown: () => invoke("notes:import-markdown")
  },
  imports: {
    choose: () => invoke("imports:choose"),
    fromDropped: (files) => invoke("imports:describe-dropped", Array.from(files, (file) => webUtils.getPathForFile(file))),
    enqueue: (items, options) => invoke("imports:enqueue", items, options),
    list: () => invoke("imports:list"),
    retry: (id, sttProfileId, llmProfileId) => invoke("imports:retry", id, sttProfileId, llmProfileId),
    cancel: (id) => invoke("imports:cancel", id),
    skipDiarization: (id) => invoke("imports:skip-diarization", id),
    retranscribe: (meetingId) => invoke("imports:retranscribe", meetingId),
    remove: (id) => invoke("imports:remove", id),
    onJobUpdated: (callback) => {
      const listener = (_event, job) => callback(job);
      ipcRenderer.on("imports:job-updated", listener);
      return () => ipcRenderer.removeListener("imports:job-updated", listener);
    },
    onMeetingUpdated: (callback) => {
      const listener = (_event, meeting) => callback(meeting);
      ipcRenderer.on("imports:meeting-updated", listener);
      return () => ipcRenderer.removeListener("imports:meeting-updated", listener);
    },
    onOpenMeeting: (callback) => {
      const listener = (_event, meetingId) => callback(meetingId);
      ipcRenderer.on("imports:open-meeting", listener);
      return () => ipcRenderer.removeListener("imports:open-meeting", listener);
    }
  },
  exports: {
    save: (meeting, format, options) => invoke("exports:save", meeting, format, options)
  },
  preferences: {
    get: () => invoke("preferences:get"),
    save: (preferences) => invoke("preferences:save", preferences)
  },
  licensing: {
    getStatus: (refresh = false) => invoke("licensing:get-status", refresh),
    activate: (licenseKey) => invoke("licensing:activate", licenseKey),
    deactivate: () => invoke("licensing:deactivate"),
    quoteDiscount: (discountCode) => invoke("licensing:quote-discount", discountCode),
    openCheckout: (discountCode) => invoke("licensing:open-checkout", discountCode),
    openRecover: () => invoke("licensing:open-recover")
  },
  updates: {
    getState: () => invoke("updates:get-state"),
    check: () => invoke("updates:check"),
    openDownload: () => invoke("updates:open-download"),
    download: () => invoke("updates:download"),
    restartToUpdate: () => invoke("updates:restart-to-update"),
    cancelDownload: () => invoke("updates:cancel-download"),
    onDownloadProgress: (callback) => {
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on("updates:download-progress", listener);
      return () => ipcRenderer.removeListener("updates:download-progress", listener);
    },
    onAvailable: (callback) => {
      const listener = (_event, result) => callback(result);
      ipcRenderer.on("updates:available", listener);
      return () => ipcRenderer.removeListener("updates:available", listener);
    },
    // macOS 自动更新下载完成（已校验、等待重启安装）：全局 toast 与系统通知的渲染层入口。
    onReady: (callback) => {
      const listener = (_event, result) => callback(result);
      ipcRenderer.on("updates:ready", listener);
      return () => ipcRenderer.removeListener("updates:ready", listener);
    },
    // 系统通知点击：直达「设置 → 软件更新」。
    onOpenSettings: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("updates:open-settings", listener);
      return () => ipcRenderer.removeListener("updates:open-settings", listener);
    }
  },
  assistant: {
    status: () => invoke("assistant:status"),
    save: (access) => invoke("assistant:save", access),
    installClaude: () => invoke("assistant:install-claude")
  },
  system: {
    platform: process.platform,
    hardware: () => invoke("system:hardware"),
    getPermissions: () => invoke("system:get-permissions"),
    requestMicrophone: () => invoke("system:request-microphone"),
    openSettings: (kind = "microphone") => invoke("system:open-settings", kind),
    revealApplication: () => invoke("system:reveal-application"),
    composeMail: (payload) => invoke("system:compose-mail", payload),
    shareText: (text) => invoke("system:share-text", text),
    relaunchForPermissionSetup: () => invoke("system:relaunch-for-permission-setup"),
    closePermissionHelper: () => ipcRenderer.send("system:close-permission-helper"),
    onSuspend: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("system:suspend", listener);
      return () => ipcRenderer.removeListener("system:suspend", listener);
    },
    onResume: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("system:resume", listener);
      return () => ipcRenderer.removeListener("system:resume", listener);
    },
    // 原生应用菜单的业务动作（新建 / 导入 / 偏好设置 / 检查更新 / 搜索）。
    onMenuAction: (callback) => {
      const listener = (_event, action) => callback(action);
      ipcRenderer.on("menu:action", listener);
      return () => ipcRenderer.removeListener("menu:action", listener);
    },
    // 退出握手：主进程在 app.exit() 前请求冲刷，渲染层写完编辑/逐字稿后回执。
    onFlushBeforeQuit: (callback) => {
      const listener = (_event, token) => callback(token);
      ipcRenderer.on("app:flush-before-quit", listener);
      return () => ipcRenderer.removeListener("app:flush-before-quit", listener);
    },
    notifyFlushComplete: (token) => ipcRenderer.send("app:flush-complete", token)
  },
  storage: {
    usage: () => invoke("storage:usage"),
    trashMeetingAudio: (meetingId) => invoke("storage:trash-meeting-audio", meetingId),
    purgeDeleted: (meetingIds) => invoke("storage:purge-deleted", meetingIds ?? null),
    clearCache: () => invoke("storage:clear-cache"),
    trashModel: (modelPath) => invoke("storage:trash-model", modelPath),
    deleteOllamaModel: (profileId, modelName) => invoke("storage:delete-ollama-model", profileId, modelName)
  },
  window: {
    toggleMini: (enabled) => invoke("window:toggle-mini", enabled),
    onMiniChanged: (callback) => {
      const listener = (_event, enabled) => callback(enabled);
      ipcRenderer.on("window:mini-changed", listener);
      return () => ipcRenderer.removeListener("window:mini-changed", listener);
    }
  }
});
