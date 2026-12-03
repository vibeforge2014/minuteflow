/**
 * 客户端内置更新日志：直接从仓库根 CHANGELOG.md 打包，保证静默升级后离线也能秒开更新内容，
 * 并可与远端更新清单里的 changelog 合并以支持跨版本汇总。
 */
import changelogMarkdown from "../../CHANGELOG.md?raw";
import {
  collectReleasesBetween,
  compareSemver,
  findReleaseEntry,
  mergeChangelogReleases,
  parseChangelog,
  type ChangelogRelease
} from "../../shared/changelog.mjs";

export const bundledChangelog: ChangelogRelease[] = parseChangelog(changelogMarkdown);

export { collectReleasesBetween, compareSemver, findReleaseEntry, mergeChangelogReleases };
export type { ChangelogRelease };
