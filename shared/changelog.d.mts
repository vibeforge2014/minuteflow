export interface ChangelogSection {
  title: string;
  items: string[];
}

export interface ChangelogRelease {
  version: string;
  date: string;
  sections: ChangelogSection[];
}

export function compareSemver(left: string, right: string): -1 | 0 | 1 | null;
export function parseChangelog(markdown: string): ChangelogRelease[];
export function sanitizeChangelog(input: unknown, maxReleases?: number): ChangelogRelease[];
export function findReleaseEntry(releases: ChangelogRelease[], version: string): ChangelogRelease | null;
export function collectReleasesBetween(
  releases: ChangelogRelease[],
  fromVersion: string | undefined,
  toVersion: string | undefined
): ChangelogRelease[];
export function mergeChangelogReleases(
  remoteReleases?: ChangelogRelease[],
  localReleases?: ChangelogRelease[]
): ChangelogRelease[];
export function formatReleaseSummaryText(release: ChangelogRelease | null | undefined): string;
export function formatReleaseMarkdown(release: ChangelogRelease | null | undefined): string;
