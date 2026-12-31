/** 外部助手只读会议：没选的主题、已删除的会议一次也读不到；新旧两版协议都能接。 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { clientLabel, limitLibrary, listReads, loadAccess, normalizeAccess, recordReads, saveAccess } from "../electron/services/assistant-access.mjs";
import { assistantCommands, buildClaudeExtension } from "../electron/services/assistant-setup.mjs";
import { createMemoryLibrary } from "../electron/services/library-tools.mjs";
import { createMcpServer, serveStdio } from "../electron/services/mcp-server.mjs";

const meeting = (id: string, title: string, topicId: string | undefined, text: string, extra: object = {}) => ({
  id, title, topicId, scheduledAt: "2026-12-20T10:00:00", participants: ["方琪"], notes: [], goals: [],
  transcript: [{ id: `${id}-s`, speakerId: "a", speakerName: "方琪", text, startMs: 63_000, endMs: 65_000, status: "final", track: "microphone" }],
  summary: { overview: `${title}的概览`, topics: [], keyPoints: [], decisions: [], openQuestions: [], risks: [], nextSteps: [], actionItems: [{ id: `${id}-a`, title: `${title}要做的事`, owner: "方琪", dueDate: "周五", status: "todo", done: false, evidenceSegmentIds: [`${id}-s`] }] },
  ...extra
});
const everything = () => createMemoryLibrary([
  meeting("open", "开业筹备会", "shop", "保温杯我来订。"),
  meeting("pay", "薪资讨论", "secret", "保温杯的预算里包含年终奖。"),
  meeting("loose", "随手一录", undefined, "保温杯放在前台。"),
  meeting("gone", "删掉的会", "shop", "保温杯不要了。", { deletedAt: "2026-12-21T10:00:00" })
], [{ id: "shop", name: "新店" }, { id: "secret", name: "薪资" }]);

interface Reply { id: number; result?: Record<string, never> & { content?: { text: string }[]; isError?: boolean; tools?: { name: string; annotations: object }[] }; error?: { code: number; data?: object } }
const server = (access: { enabled: boolean; topicIds: string[] }, reads: string[][] = []) => {
  const handle = createMcpServer({
    version: "0.5.0",
    openLibrary: async () => (access.enabled ? { store: limitLibrary(everything(), normalizeAccess(access)) } : { refusal: "没有打开" }),
    onRead: async (ids: string[], client: string) => { reads.push([...ids, client]); }
  });
  let id = 0;
  return {
    raw: handle as (message: unknown) => Promise<Reply | null>,
    call: async (name: string, args: object) => {
      const reply = await handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) as Reply;
      return { text: reply.result?.content?.[0].text ?? "", isError: reply.result?.isError === true };
    }
  };
};

describe("读得到哪些会议", () => {
  it("默认什么都不给；文件坏了也按没授权算", async () => {
    expect(normalizeAccess(null)).toEqual({ enabled: false, topicIds: [] });
    expect(normalizeAccess({ enabled: "yes", topicIds: "shop" })).toEqual({ enabled: false, topicIds: [] });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "mf-access-")), "config", "access.json");
    expect(await loadAccess(file)).toEqual({ enabled: false, topicIds: [] });
    await saveAccess(file, { enabled: true, topicIds: ["shop", "shop"] });
    expect(await loadAccess(file)).toEqual({ enabled: true, topicIds: ["shop"] });
    writeFileSync(file, "{ 坏掉");
    expect(await loadAccess(file)).toEqual({ enabled: false, topicIds: [] });
  });

  it("没选的主题和已删除的会议，换什么办法都读不到", async () => {
    const reads: string[][] = [];
    const { call } = server({ enabled: true, topicIds: ["shop"] }, reads);
    const outputs = [
      await call("search_meetings", {}), await call("search_meetings", { query: "保温杯" }), await call("search_meetings", { query: "年终奖" }),
      await call("search_meetings", { participant: "方琪" }), await call("search_meetings", { topic: "薪资" }), await call("list_action_items", { status: "all" }),
      ...await Promise.all(["M1", "M2", "M3", "pay", "gone"].map((label) => call("read_meeting", { meeting: label, part: "transcript" })))
    ].map(({ text }) => text).join("\n");
    expect(outputs).toContain("保温杯我来订");
    for (const hidden of ["薪资讨论", "年终奖。", "随手一录", "前台", "删掉的会", "不要了"]) expect(outputs).not.toContain(hidden);
    expect(new Set(reads.flatMap((entry) => entry.slice(0, -1)))).toEqual(new Set(["open"]));
  });

  it("没归主题的会议要单独选；中途取消，手里的编号也打不开", async () => {
    const access = { enabled: true, topicIds: ["unfiled"] };
    const { call } = server(access);
    expect((await call("search_meetings", {})).text).toContain("M1｜随手一录");
    access.topicIds = ["shop"];
    expect((await call("read_meeting", { meeting: "M1", part: "minutes" })).isError).toBe(true);
    access.enabled = false;
    expect(await call("search_meetings", {})).toEqual({ text: "没有打开", isError: true });
  });
});

describe("协议", () => {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "codex-mcp-client", version: "1" } };

  it("旧助手先握手：沿用它的版本，不认识的版本给出最新的旧版", async () => {
    const { raw } = server({ enabled: true, topicIds: ["shop"] });
    expect((await raw({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-ai" } } }))?.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "minuteflow" }, capabilities: { tools: {} } });
    expect((await raw({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }))?.result).toMatchObject({ protocolVersion: "2025-11-25" });
    expect(await raw({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect((await raw({ jsonrpc: "2.0", id: 3, method: "ping" }))?.result).toEqual({});
    const listed = (await raw({ jsonrpc: "2.0", id: 4, method: "tools/list" }))?.result;
    expect(listed).not.toHaveProperty("resultType");
    expect(listed?.tools?.map((tool) => tool.name)).toEqual(["search_meetings", "read_meeting", "list_action_items"]);
    expect(listed?.tools?.every((tool) => (tool.annotations as { readOnlyHint: boolean }).readOnlyHint)).toBe(true);
  });

  it("新助手不握手：每个请求自带版本，不支持的版本列出支持哪些", async () => {
    const reads: string[][] = [];
    const { raw } = server({ enabled: true, topicIds: ["shop"] }, reads);
    expect((await raw({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } }))?.result).toMatchObject({ resultType: "complete", supportedVersions: expect.arrayContaining(["2026-07-28", "2025-11-25"]), cacheScope: "private", ttlMs: expect.any(Number) });
    expect((await raw({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } }))?.result).toMatchObject({ resultType: "complete", cacheScope: "private", ttlMs: expect.any(Number) });
    expect((await raw({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_action_items", _meta: meta } }))?.result).toMatchObject({ resultType: "complete" });
    expect(reads).toEqual([["open", "codex-mcp-client"]]);
    expect((await raw({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } } }))?.error)
      .toMatchObject({ code: -32022, data: { requested: "2030-01-01", supported: expect.arrayContaining(["2026-07-28"]) } });
  });

  it("没有写入工具；不认识的方法、坏掉的一行都有回应，后面的照常处理", async () => {
    const { raw } = server({ enabled: true, topicIds: ["shop"] });
    expect((await raw({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete_meeting" } }))?.error?.code).toBe(-32602);
    expect((await raw({ jsonrpc: "2.0", id: 2, method: "resources/list" }))?.error?.code).toBe(-32601);
    const input = new PassThrough();
    const output = new PassThrough();
    const done = serveStdio(raw, input, output);
    input.end('{ 坏掉\n\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n');
    await done;
    const lines = String(output.read()).trim().split("\n").map((line) => JSON.parse(line) as Reply);
    expect(lines.map((line) => line.error?.code ?? line.id)).toEqual([-32700, 7]);
  });

  it("读库出错时说明怎么办，不把内部错误发出去", async () => {
    const handle = createMcpServer({ version: "1", openLibrary: async () => { throw new Error("no such column: /Users/someone"); } });
    const reply = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_meetings" } }) as Reply;
    expect(reply.result?.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain("someone");
  });
});

describe("接入和记录", () => {
  it("最近读过：同一个助手读同一场只留最近一次，坏行跳过", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "mf-reads-")), "reads.jsonl");
    await recordReads(file, ["a", "b"], "claude-code", new Date("2026-12-20T10:00:00Z"));
    await recordReads(file, ["a"], "claude-code", new Date("2026-12-21T10:00:00Z"));
    writeFileSync(file, "坏行\n", { flag: "a" });
    await recordReads(file, ["a"], "codex-mcp-client", new Date("2026-12-22T10:00:00Z"));
    expect((await listReads(file)).map(({ meetingId, client, at }) => [meetingId, client, at.slice(8, 10)])).toEqual([["a", "Codex", "22"], ["a", "Claude Code", "21"], ["b", "Claude Code", "20"]]);
    expect(clientLabel("claude-ai")).toBe("Claude");
    expect(clientLabel("\u0000 ")).toBe("外部助手");
  });

  it("命令和安装包在带空格、引号的路径下也能用", async () => {
    const app = path.join(mkdtempSync(path.join(tmpdir(), "mf app's ")), "Minute Flow");
    writeFileSync(app, '#!/bin/sh\nprintf "%s|" "$0" "$@"\n', { mode: 0o755 });
    const run = (script: string) => execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
    const launch = [app, "--mcp"];
    expect(run(assistantCommands(launch).codex.split(" -- ")[1])).toBe(`${app}|--mcp|`);
    const zip = await JSZip.loadAsync(await buildClaudeExtension({ launch, version: "0.5.0", icon: null }));
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
    expect(manifest).toMatchObject({ manifest_version: "0.3", name: "minuteflow", version: "0.5.0", author: { name: "MinuteFlow" }, server: { type: "binary" } });
    expect(zip.file(manifest.server.entry_point)).toBeTruthy();
    expect(run(await zip.file(manifest.server.entry_point)!.async("string"))).toBe(`${app}|--mcp|`);
  });
});
