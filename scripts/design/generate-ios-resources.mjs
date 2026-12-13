#!/usr/bin/env node
/**
 * 生成 iOS 端共享数据资源，保证桌面与 iOS 用同一份事实源：
 *
 * - shared/hotword-domains.mjs     → Resources/hotword-domains.json（内置领域热词与同音别名）
 * - ios/MeetingAssistant/CHANGELOG.md → Resources/changelog.json（iOS 版本更新日志）
 *
 * 用法：
 *   node scripts/design/generate-ios-resources.mjs          # 写入
 *   node scripts/design/generate-ios-resources.mjs --check  # 仅校验是否一致（CI / npm test）
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOTWORD_DOMAINS } from "../../shared/hotword-domains.mjs";
import { parseChangelog } from "../../shared/changelog.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const iosRoot = join(root, "ios", "MeetingAssistant");
const resources = join(iosRoot, "MeetingAssistant", "Resources");
const check = process.argv.includes("--check");

const domains = HOTWORD_DOMAINS.map((domain) => ({
  id: domain.id,
  label: domain.label,
  triggers: domain.triggers,
  terms: domain.terms.map((entry) => ({
    term: entry.term,
    aliases: entry.aliases ?? [],
    weight: entry.weight ?? 58
  }))
}));

const changelog = parseChangelog(await readFile(join(iosRoot, "CHANGELOG.md"), "utf8"));

const outputs = [
  [join(resources, "hotword-domains.json"), `${JSON.stringify(domains, null, 2)}\n`],
  [join(resources, "changelog.json"), `${JSON.stringify(changelog, null, 2)}\n`]
];

let stale = false;
for (const [path, content] of outputs) {
  const current = await readFile(path, "utf8").catch(() => "");
  if (current === content) continue;
  if (check) {
    stale = true;
    console.error(`过期：${path}（运行 node scripts/design/generate-ios-resources.mjs 重新生成）`);
  } else {
    await writeFile(path, content);
    console.log(`已写入 ${path}`);
  }
}
if (stale) process.exit(1);
