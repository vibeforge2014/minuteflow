import catalog from "../../shared/diarization-models.json";
import type { DiarizationScanResult, DownloadableModel, ModelProfile } from "../types";

export type DiarizationSlot = "segmentation" | "embedding";
export type DiarizationModelFiles = Partial<Record<DiarizationSlot, { path: string; name: string }>>;

/** One catalog for the desktop downloader and the browser settings preview. */
const models: DownloadableModel[] = catalog.map((model) => ({
  ...model, group: "diarization", engine: "diarization", digestAlgorithm: "sha256", installed: false
}));
/** 区分发言人必需的两个模型。 */
export const DIARIZATION_SETUP_MODELS = models.filter((model) => !model.optional);
/** 可选的增强模型，只有 Apple 芯片的 Mac 会列出来。 */
export const DIARIZATION_TURN_MODEL = models.find((model) => model.optional)!;

export const diarizationSlotOf = (modelId: string): DiarizationSlot => modelId.includes("segmentation") ? "segmentation" : "embedding";
export const diarizationPathKey = (slot: DiarizationSlot) => slot === "segmentation" ? "segmentationModelPath" : "embeddingModelPath";

export function findDiarizationFiles(profile: ModelProfile, models: DownloadableModel[], scan: DiarizationScanResult): DiarizationModelFiles {
  const files: DiarizationModelFiles = {};
  for (const slot of ["segmentation", "embedding"] as const) {
    if (profile.options[diarizationPathKey(slot)]?.trim()) continue;
    const installed = models.find((model) => model.group === "diarization" && !model.optional && model.installed && model.localPath && diarizationSlotOf(model.id) === slot);
    const found = installed?.localPath ? { path: installed.localPath, name: installed.fileName ?? installed.id } : scan[slot][0];
    if (found) files[slot] = found;
  }
  return files;
}

/** Save both detected slots atomically; never fork two incomplete profiles from one draft. */
export function configureDiarizationModels(profile: ModelProfile, files: DiarizationModelFiles, save: (profile: ModelProfile) => Promise<ModelProfile>): Promise<ModelProfile> {
  const options = { ...profile.options };
  for (const slot of ["segmentation", "embedding"] as const) {
    if (files[slot]) options[diarizationPathKey(slot)] = files[slot]!.path;
  }
  return save({ ...profile, kind: "diarization", transport: "sherpa-onnx", name: "本地声纹识别", enabled: true, options });
}

/** Reuse installed files first and persist each completed slot so retries resume. */
export async function prepareDiarizationModels(profile: ModelProfile, models: {
  catalog(): Promise<DownloadableModel[]>;
  scanDiarization(): Promise<DiarizationScanResult>;
  download(id: string): Promise<{ path: string; name: string }>;
  save(profile: ModelProfile): Promise<ModelProfile>;
}, onDownload: (model: DownloadableModel) => void) {
  const [catalog, scan] = await Promise.all([
    models.catalog().catch(() => DIARIZATION_SETUP_MODELS),
    models.scanDiarization().catch(() => ({ segmentation: [], embedding: [] }))
  ]);
  const detected = findDiarizationFiles(profile, catalog, scan);
  let current = Object.keys(detected).length
    ? await configureDiarizationModels(profile, detected, models.save)
    : profile;

  for (const model of DIARIZATION_SETUP_MODELS) {
    const slot = diarizationSlotOf(model.id);
    if (current.options[diarizationPathKey(slot)]?.trim()) continue;
    onDownload(model);
    const file = await models.download(model.id);
    current = await configureDiarizationModels(current, { [slot]: file }, models.save);
  }
  return current;
}
