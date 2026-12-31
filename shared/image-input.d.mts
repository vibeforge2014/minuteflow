import type { ModelProfile } from "../src/types";

export type ImageInputStatus = "ready" | "untested" | "unsupported";
export function imageInputFingerprint(profile: Partial<ModelProfile> | undefined): string;
export function imageInputStatus(profile: ModelProfile | undefined): ImageInputStatus;
