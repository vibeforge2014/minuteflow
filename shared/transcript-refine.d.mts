interface RefineSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  track: string;
  speakerId: string;
  speakerName: string;
  edited?: boolean;
}

export function shouldAcceptRefinedTrack(
  liveSegments: Array<{ text: string }>,
  refinedSegments: Array<{ text: string }>,
  options?: { minRatio?: number; minLiveChars?: number }
): boolean;

export function assignSpeakersByOverlap<T extends { startMs: number; endMs: number }>(
  refined: T[],
  live: Array<{ startMs: number; endMs: number; speakerId: string; speakerName: string }>,
  fallback: { speakerId: string; speakerName: string }
): Array<T & { speakerId: string; speakerName: string }>;

export function mergeRefinedTranscript<T extends RefineSegment>(
  current: T[],
  snapshot: T[] | null,
  refinedByTrack: Record<string, T[]>,
  windowsByTrack?: Record<string, Array<{ startMs: number; endMs: number }>> | null
): T[];

export function segmentInWindows(
  segment: { startMs: number; endMs: number },
  windows?: Array<{ startMs: number; endMs: number }> | null
): boolean;
