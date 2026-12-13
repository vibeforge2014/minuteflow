import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("iOS 共享数据资源", () => {
  it("内置领域热词与 iOS 更新日志 JSON 与源文件保持一致", () => {
    const script = path.join(__dirname, "..", "scripts", "design", "generate-ios-resources.mjs");
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });
});
