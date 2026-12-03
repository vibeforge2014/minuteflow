/**
 * 结构化版本更新日志列表：用于「设置 → 软件更新」展示待安装更新、刚升级完成的新版本变更，
 * 以及下方可折叠的近期版本历史。
 */
import type { ChangelogRelease } from "../../lib/changelog";

function sectionTone(title: string) {
  if (/新增|新功能/.test(title)) return "added";
  if (/修复|修正/.test(title)) return "fixed";
  return "improved";
}

export function ReleaseNotesList({
  releases,
  compact = false
}: {
  releases: ChangelogRelease[];
  compact?: boolean;
}) {
  if (!releases.length) return null;
  const multiVersion = releases.length > 1;
  return (
    <div className={`update-changelog ${compact ? "update-changelog--compact" : ""}`}>
      {releases.map((release) => (
        <article key={release.version} className="update-changelog__release">
          {(multiVersion || compact) && (
            <header className="update-changelog__head">
              <strong>v{release.version}</strong>
              {release.date && <time dateTime={release.date}>{release.date}</time>}
            </header>
          )}
          {release.sections.map((section) => (
            <div key={`${release.version}-${section.title}`} className="update-changelog__section">
              <span className={`update-changelog__tag update-changelog__tag--${sectionTone(section.title)}`}>
                {section.title}
              </span>
              <ul>
                {section.items.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ))}
        </article>
      ))}
    </div>
  );
}
