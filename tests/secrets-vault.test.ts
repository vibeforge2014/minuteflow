import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const userData = mkdtempSync(path.join(tmpdir(), "minuteflow-secrets-"));

vi.mock("electron", () => ({
  app: { getPath: () => userData },
  safeStorage: { isEncryptionAvailable: () => false }
}));

const { deleteSecret, flushSecrets, storeSecret } = await import("../electron/services/secrets.mjs");

afterAll(() => rmSync(userData, { recursive: true, force: true }));

describe("密钥库并发写入", () => {
  it("写盘完成前的连续修改都落盘，后写的不会抹掉先写的条目", async () => {
    const keep = storeSecret("sk-keep");
    const doomed = storeSecret("sk-doomed");
    // 三次修改都发生在任何一次写盘完成之前。
    deleteSecret(doomed);
    const license = storeSecret("license-key");
    await flushSecrets();

    const vault = JSON.parse(readFileSync(path.join(userData, "secrets.json"), "utf8"));
    expect(Object.keys(vault).sort()).toEqual([keep, license].sort());
    expect(vault[keep].data).toBe("sk-keep");
    expect(vault[license].data).toBe("license-key");
  });
});
