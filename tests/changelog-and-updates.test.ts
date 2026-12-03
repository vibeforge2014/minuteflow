import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectReleasesBetween,
  compareSemver,
  findReleaseEntry,
  formatReleaseMarkdown,
  formatReleaseSummaryText,
  mergeChangelogReleases,
  parseChangelog,
  sanitizeChangelog
} from "../shared/changelog.mjs";
import { validateUpdateManifest } from "../electron/services/updates.mjs";

const SAMPLE_MD = `
# 更新日志

## 0.1.52 · 2026-12-10

### 新增
- 支持双端后台无感更新与更新日志展示。

### 修复
- 修复搜索框失焦问题。

## 0.1.51 · 2026-12-05

### 优化
- 优化深色模式转写悬浮样式。

## 0.1.50 · 2026-12-01

- 不带分类标题的顶层更新要点。
`;

describe("CHANGELOG.md 解析、跨版本汇总与清单校验", () => {
  it("正确解析多版本、日期、分类小节及无小节顶层要点", () => {
    const releases = parseChangelog(SAMPLE_MD);
    expect(releases.map((item) => item.version)).toEqual(["0.1.52", "0.1.51", "0.1.50"]);
    expect(releases[0]).toEqual({
      version: "0.1.52",
      date: "2026-12-10",
      sections: [
        { title: "新增", items: ["支持双端后台无感更新与更新日志展示。"] },
        { title: "修复", items: ["修复搜索框失焦问题。"] }
      ]
    });
    expect(releases[2].sections).toEqual([
      { title: "更新", items: ["不带分类标题的顶层更新要点。"] }
    ]);
  });

  it("跨版本升级时自动汇总 (fromVersion, toVersion] 之间的所有版本", () => {
    const releases = parseChangelog(SAMPLE_MD);
    expect(collectReleasesBetween(releases, "0.1.50", "0.1.52").map((item) => item.version))
      .toEqual(["0.1.52", "0.1.51"]);
    expect(collectReleasesBetween(releases, "0.1.51", "0.1.52").map((item) => item.version))
      .toEqual(["0.1.52"]);
    expect(collectReleasesBetween(releases, "", "0.1.52").map((item) => item.version))
      .toEqual(["0.1.52"]);
    expect(compareSemver("0.1.52", "0.1.50")).toBe(1);
    expect(compareSemver("0.1.50", "0.1.50")).toBe(0);
  });

  it("合并远端清单与内置日志时以远端优先并按版本倒序", () => {
    const local = parseChangelog(SAMPLE_MD).slice(1); // 0.1.51, 0.1.50
    const remote = [{
      version: "0.1.52",
      date: "2026-12-10",
      sections: [{ title: "新增", items: ["远端最新说明"] }]
    }, {
      version: "0.1.51",
      date: "2026-12-05",
      sections: [{ title: "优化", items: ["远端覆盖说明"] }]
    }];
    const merged = mergeChangelogReleases(remote, local);
    expect(merged.map((item) => item.version)).toEqual(["0.1.52", "0.1.51", "0.1.50"]);
    expect(findReleaseEntry(merged, "0.1.51")?.sections[0].items).toEqual(["远端覆盖说明"]);
  });

  it("仓库根目录 CHANGELOG.md 包含当前 package.json 版本且可格式化为纯文本与 Markdown", () => {
    const root = process.cwd();
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    const releases = parseChangelog(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"));
    const current = findReleaseEntry(releases, pkg.version);
    expect(current).not.toBeNull();
    expect(formatReleaseSummaryText(current)).toContain("【");
    expect(formatReleaseMarkdown(current)).toContain("### ");
  });

  it("validateUpdateManifest 校验并保留结构化 changelog，同时过滤非法条目", () => {
    const sanitized = sanitizeChangelog([
      { version: "not-a-version", date: "2026-12-01", sections: [{ title: "新增", items: ["ignored"] }] },
      { version: "0.1.52", date: "2026-12-10", sections: [{ title: "新增", items: ["真实更新", "  "] }] }
    ]);
    expect(sanitized).toEqual([
      { version: "0.1.52", date: "2026-12-10", sections: [{ title: "新增", items: ["真实更新"] }] }
    ]);

    const manifest = validateUpdateManifest({
      schemaVersion: 1,
      version: "0.1.52",
      platform: "darwin",
      architectures: ["arm64"],
      publishedAt: "2026-12-10T08:00:00Z",
      notes: "【新增】真实更新",
      changelog: sanitized,
      downloadUrl: "https://zensoft.top/minuteflow/downloads/macos/latest/"
    });
    expect(manifest.changelog).toEqual(sanitized);
  });
});
