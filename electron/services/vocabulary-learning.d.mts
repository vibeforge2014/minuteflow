export interface VocabularyObservation {
  term: string;
  wrong: string;
}

export interface VocabularyRecord extends VocabularyObservation {
  count: number;
  active: boolean;
}

export const LEARN_THRESHOLD: number;
export const TOPIC_VOCABULARY_LIMIT: number;

export function extractCorrectionPairs(
  before: string,
  after: string,
  options?: { knownTerms?: string[] }
): Array<{ wrong: string; right: string }>;

export function qualifyCorrection(pair: { wrong?: string; right?: string }): VocabularyObservation | null;

export function applyObservations<T extends VocabularyRecord>(
  entries: T[],
  observations: VocabularyObservation[],
  options?: { explicit?: boolean }
): { entries: Array<T | VocabularyRecord>; learned: Array<T | VocabularyRecord> };

export function vocabularyToGlossary(entries: VocabularyRecord[]): string[];
