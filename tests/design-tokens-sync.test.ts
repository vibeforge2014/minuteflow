import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("跨平台设计令牌", () => {
  it("iOS 生成的令牌与资产颜色和 src/styles/tokens.css 保持一致", () => {
    const script = path.join(__dirname, "..", "scripts", "design", "generate-ios-tokens.mjs");
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });
});
