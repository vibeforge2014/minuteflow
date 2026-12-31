/**
 * 注册全部渲染层 IPC 通道。每个领域一个模块，统一经 trustedHandle 做发送方校验。
 */
import { registerMeetingsIpc } from "./meetings.mjs";
import { registerVoiceprintsIpc } from "./voiceprints.mjs";
import { registerVocabularyIpc } from "./vocabulary.mjs";
import { registerRecordingsIpc } from "./recordings.mjs";
import { registerTranscriptionIpc } from "./transcription.mjs";
import { registerSummaryIpc } from "./summary.mjs";
import { registerPagesIpc } from "./pages.mjs";
import { registerChatIpc } from "./chat.mjs";
import { registerModelsIpc } from "./models.mjs";
import { registerNotesIpc } from "./notes.mjs";
import { registerImportsIpc } from "./imports.mjs";
import { registerExportsIpc } from "./exports.mjs";
import { registerPreferencesIpc } from "./preferences.mjs";
import { registerUpdatesIpc } from "./updates.mjs";
import { registerLicensingIpc } from "./licensing.mjs";
import { registerSystemIpc } from "./system.mjs";
import { registerStorageIpc } from "./storage.mjs";
import { registerWindowIpc } from "./window.mjs";
import { registerAssistantIpc } from "./assistant.mjs";

export function registerIpc() {
  registerMeetingsIpc();
  registerVoiceprintsIpc();
  registerVocabularyIpc();
  registerRecordingsIpc();
  registerTranscriptionIpc();
  registerSummaryIpc();
  registerPagesIpc();
  registerChatIpc();
  registerModelsIpc();
  registerNotesIpc();
  registerImportsIpc();
  registerExportsIpc();
  registerPreferencesIpc();
  registerUpdatesIpc();
  registerLicensingIpc();
  registerSystemIpc();
  registerStorageIpc();
  registerWindowIpc();
  registerAssistantIpc();
}
