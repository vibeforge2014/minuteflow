/** 原生绑定和 sherpa-onnx 自带的推理库必须是同一个版本，升级其中一个时这里会报错。 */
import { describe, expect, it } from "vitest";
import { nemotronSupported, openNemotron } from "../electron/services/nemotron-runtime.mjs";

describe.runIf(process.platform === "darwin" && process.arch === "arm64")("Nemotron 运行时", () => {
  it("绑定能载入，模型文件不存在时报出原因而不是崩溃", () => {
    expect(nemotronSupported()).toBe(true);
    expect(() => openNemotron("/nonexistent/nemotron.onnx")).toThrow(/File doesn't exist/);
  });
});
