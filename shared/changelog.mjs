/**
 * 更新日志（CHANGELOG.md）的解析、校验、跨版本汇总与格式化纯逻辑。
 * 由桌面渲染层（内置离线日志）、主进程更新服务（校验远端清单中的 changelog）
 * 与发版脚本（write-release-manifest / verify-release / CI）共同复用。
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const RELEASE_HEADING_RE = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*(?:[·•—–|-]|\()\s*([0-9]{4}-[0-9]{2}-[0-9]{2})\)?)?\s*$/;
const SECTION_HEADING_RE = /^###\s+(.+?)\s*$/;
const BULLET_ITEM_RE = /^(?:[-*•]|\d+\.)\s+(.+?)\s*$/;

function parseSemverParts(version) {
  const match = SEMVER_RE.exec(String(version ?? "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : []
  };
}

/**
 * 比较两个 semver 版本号：left > right 返回 1，相等返回 0，left < right 返回 -1。
 * 任一参数非法时返回 null。
 */
export function compareSemver(left, right) {
  const a = parseSemverParts(left);
  const b = parseSemverParts(right);
  if (!a || !b) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < maxLen; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNum = /^\d+$/.test(leftPart) ? Number(leftPart) : null;
    const rightNum = /^\d+$/.test(rightPart) ? Number(rightPart) : null;
    if (leftNum !== null && rightNum !== null) {
      if (leftNum !== rightNum) return leftNum > rightNum ? 1 : -1;
    } else if (leftNum !== null) {
      return -1;
    } else if (rightNum !== null) {
      return 1;
    } else if (leftPart !== rightPart) {
      return leftPart > rightPart ? 1 : -1;
    }
  }
  return 0;
}

/**
 * 解析面向用户的 CHANGELOG.md，返回按文档顺序排列的结构化版本条目。
 * 支持 `## 0.1.50 · 2026-12-01`、`## v0.1.50 (2026-12-01)`、`## 0.1.50` 等常见写法；
 * 没有 `###` 分节标题的顶层列表会自动归入「更新」节。
 */
export function parseChangelog(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  const releases = [];
  let currentRelease = null;
  let currentSection = null;

  const ensureSection = (title) => {
    if (!currentRelease) return null;
    const existing = currentRelease.sections.find((section) => section.title === title);
    if (existing) {
      currentSection = existing;
      return existing;
    }
    const created = { title, items: [] };
    currentRelease.sections.push(created);
    currentSection = created;
    return created;
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const releaseMatch = RELEASE_HEADING_RE.exec(line);
    if (releaseMatch) {
      currentRelease = {
        version: releaseMatch[1],
        date: releaseMatch[2] || "",
        sections: []
      };
      currentSection = null;
      releases.push(currentRelease);
      continue;
    }

    if (!currentRelease) continue;

    const sectionMatch = SECTION_HEADING_RE.exec(line);
    if (sectionMatch) {
      ensureSection(sectionMatch[1].trim());
      continue;
    }

    const bulletMatch = BULLET_ITEM_RE.exec(line);
    if (bulletMatch) {
      const target = currentSection ?? ensureSection("更新");
      target?.items.push(bulletMatch[1].trim());
    }
  }

  return releases
    .map((release) => ({
      ...release,
      sections: release.sections.filter((section) => section.items.length > 0)
    }))
    .filter((release) => release.sections.length > 0);
}

/**
 * 校验并裁剪来自远端清单的 changelog 数组，防止异常输入污染界面。
 */
export function sanitizeChangelog(input, maxReleases = 12) {
  if (!Array.isArray(input)) return [];
  const result = [];
  for (const raw of input) {
    if (result.length >= maxReleases) break;
    if (!raw || typeof raw !== "object") continue;
    const version = String(raw.version ?? "").trim().replace(/^v/, "");
    if (!parseSemverParts(version)) continue;
    const date = typeof raw.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.date.trim())
      ? raw.date.trim()
      : "";
    const rawSections = Array.isArray(raw.sections) ? raw.sections : [];
    const sections = [];
    for (const rawSection of rawSections) {
      if (sections.length >= 8) break;
      if (!rawSection || typeof rawSection !== "object") continue;
      const title = typeof rawSection.title === "string" ? rawSection.title.trim().slice(0, 24) : "更新";
      const items = Array.isArray(rawSection.items)
        ? rawSection.items
          .filter((item) => typeof item === "string" && item.trim())
          .map((item) => item.trim().slice(0, 300))
          .slice(0, 20)
        : [];
      if (items.length) sections.push({ title: title || "更新", items });
    }
    if (sections.length) result.push({ version, date, sections });
  }
  return result;
}

/** 精确查找指定版本的日志条目。 */
export function findReleaseEntry(releases, version) {
  const normalized = String(version ?? "").trim().replace(/^v/, "");
  if (!normalized || !Array.isArray(releases)) return null;
  return releases.find((item) => String(item.version).replace(/^v/, "") === normalized) ?? null;
}

/**
 * 收集跨版本升级区间 `(fromVersion, toVersion]` 内的所有版本日志（按版本号倒序）。
 * 若 fromVersion 缺省或无效，则只返回 toVersion 自身条目。
 */
export function collectReleasesBetween(releases, fromVersion, toVersion) {
  if (!Array.isArray(releases) || !releases.length) return [];
  const hasFrom = Boolean(parseSemverParts(fromVersion));
  const hasTo = Boolean(parseSemverParts(toVersion));
  if (!hasTo) return [];
  if (!hasFrom) {
    const exact = findReleaseEntry(releases, toVersion);
    return exact ? [exact] : [];
  }
  const filtered = releases.filter((entry) => {
    const aboveFrom = compareSemver(entry.version, fromVersion);
    const upToTarget = compareSemver(entry.version, toVersion);
    return aboveFrom !== null && aboveFrom > 0 && upToTarget !== null && upToTarget <= 0;
  });
  return filtered.sort((left, right) => (compareSemver(right.version, left.version) ?? 0));
}

/** 合并远端清单日志与客户端内置日志（同版本以远端优先，按版本号倒序）。 */
export function mergeChangelogReleases(remoteReleases = [], localReleases = []) {
  const byVersion = new Map();
  for (const entry of localReleases) {
    if (entry?.version) byVersion.set(entry.version, entry);
  }
  for (const entry of remoteReleases) {
    if (entry?.version) byVersion.set(entry.version, entry);
  }
  return [...byVersion.values()].sort((left, right) => (compareSemver(right.version, left.version) ?? 0));
}

/** 把单个版本条目格式化为适合旧版 `manifest.notes` 的紧凑纯文本说明。 */
export function formatReleaseSummaryText(release) {
  if (!release || !Array.isArray(release.sections)) return "";
  const lines = [];
  for (const section of release.sections) {
    if (!section.items?.length) continue;
    const prefix = section.title && section.title !== "更新" ? `【${section.title}】` : "";
    for (const item of section.items) {
      lines.push(`${prefix}${item}`);
    }
  }
  return lines.join("\n").slice(0, 4000);
}

/** 把单个版本条目格式化为 GitHub Release 可用的 Markdown 正文。 */
export function formatReleaseMarkdown(release) {
  if (!release || !Array.isArray(release.sections)) return "";
  const chunks = [];
  for (const section of release.sections) {
    if (!section.items?.length) continue;
    chunks.push(`### ${section.title}\n${section.items.map((item) => `- ${item}`).join("\n")}`);
  }
  return chunks.join("\n\n");
}
