import { afterEach, describe, expect, it } from "vitest";
import { createScreenTextHelper } from "../electron/services/screen-text.mjs";

/** 用 node 模拟 helper：慢请求后到也能对上号，收到 crash 就退出。 */
const script = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (request.op === "crash") process.exit(1);
    if (request.op === "silent") return;
    if (request.op === "bad") return console.log(JSON.stringify({ id: request.id, ok: false, error: "unreadable_image" }));
    setTimeout(() => console.log(JSON.stringify({ id: request.id, ok: true, path: request.path, pid: process.pid })), request.path === "slow" ? 60 : 0);
  });
`;
const helpers: Array<ReturnType<typeof createScreenTextHelper>> = [];
const create = (options = {}) => {
  const helper = createScreenTextHelper(process.execPath, { args: ["-e", script], timeoutMs: 20_000, ...options });
  helpers.push(helper);
  return helper;
};
afterEach(() => helpers.splice(0).forEach((helper) => helper.stop()));

describe("认字组件", () => {
  it("回答按编号对上，不受先后影响", async () => {
    const helper = create();
    const answers = await Promise.all([helper.request("text", { path: "slow" }), helper.request("text", { path: "fast" })]);
    expect(answers.map((answer) => answer.path)).toEqual(["slow", "fast"]);
  });

  it("读不了的图片给出说明", async () => {
    await expect(create().request("bad")).rejects.toThrow("这张图片无法读取");
  });

  it("意外退出时在途请求失败，下一次重新启动", async () => {
    const helper = create();
    const before = await helper.request("text", { path: "a" });
    await expect(helper.request("crash")).rejects.toThrow("已退出");
    const after = await helper.request("text", { path: "b" });
    expect(after.pid).not.toBe(before.pid);
  });

  it("没有回应时超时", async () => {
    await expect(create({ timeoutMs: 80 }).request("silent")).rejects.toThrow("超时");
  });
});
