import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IPC_CHANNELS, validateIpcArgs } from "../shared/ipc-contract.mjs";

const uuid = "7d6f2b5e-1c1a-4e5b-9f0e-2a4b6c8d0e1f";

describe("IPC 契约", () => {
  it("覆盖 preload 暴露的每个 invoke 通道", () => {
    const preload = readFileSync(path.join(__dirname, "..", "electron", "preload.cjs"), "utf8");
    const invoked = new Set([...preload.matchAll(/\binvoke\(\s*"([\w:.-]+)"/g)].map((m) => m[1]));
    expect([...invoked].sort()).toEqual([...IPC_CHANNELS].sort());
  });

  it("接受渲染层真实的调用形状（含省略的尾部可选参数）", () => {
    expect(() => validateIpcArgs("meetings:list", [])).not.toThrow();
    expect(() => validateIpcArgs("meetings:list", ["周会", false])).not.toThrow();
    expect(() => validateIpcArgs("licensing:get-status", [])).not.toThrow();
    expect(() => validateIpcArgs("recordings:append", [{
      meetingId: uuid, sessionId: uuid, track: "microphone", sequence: 3, data: new ArrayBuffer(8)
    }])).not.toThrow();
    expect(() => validateIpcArgs("transcription:chunk", [{
      profileId: "", data: new Uint8Array(4), fileName: "chunk.wav", language: "zh",
      startMs: 0, endMs: 8000, track: "system", meetingId: uuid, glossary: ["MinuteFlow"]
    }])).not.toThrow();
    expect(() => validateIpcArgs("chat:send", [{ question: "谁负责？", history: [], context: {}, streamId: "s1" }])).not.toThrow();
    expect(() => validateIpcArgs("models:set-default", ["llm", ""])).not.toThrow();
    expect(() => validateIpcArgs("meetings:save", [{ id: uuid, title: "x", extraFutureField: 1 }])).not.toThrow();
  });

  it("拒绝越界或畸形参数，并指出通道与字段", () => {
    expect(() => validateIpcArgs("meetings:get", [42])).toThrow(/meetings:get/);
    expect(() => validateIpcArgs("window:toggle-mini", ["yes"])).toThrow(/window:toggle-mini/);
    expect(() => validateIpcArgs("recordings:append", [{ meetingId: uuid, sessionId: uuid, track: "speaker", sequence: 1, data: new ArrayBuffer(1) }]))
      .toThrow(/track/);
    expect(() => validateIpcArgs("recordings:append", [{ meetingId: uuid, sessionId: uuid, track: "system", sequence: 1, data: "not-binary" }]))
      .toThrow(/data/);
    expect(() => validateIpcArgs("imports:describe-dropped", ["/etc/passwd"])).toThrow();
    expect(() => validateIpcArgs("updates:check", ["unexpected"])).toThrow(/多余/);
    expect(() => validateIpcArgs("nope:channel", [])).toThrow(/未声明/);
  });
});
