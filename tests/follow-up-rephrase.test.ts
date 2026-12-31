/** 换个说法：内容以原来那份为准，多出来的、改掉的都要标出来。 */
import { describe, expect, it, vi } from "vitest";
import { checkRephrased, rephraseFollowUp } from "../electron/services/follow-up-rephrase.mjs";

const message = "方琪，你好：\n\n「筹备会」（12月23日）上，由你跟进的事：\n- 订购保温杯 100 个，12月25日前\n   会上原话：「好，保温杯我来订。」\n\n想跟你确认：\n- 「重做招牌」什么时候能完成？\n";

describe("换个说法", () => {
  it("只换语气时没有提示", () => {
    expect(checkRephrased(message, "方琪你好，辛苦 12月25日前把 100 个保温杯订好（12月23日「筹备会」定的）。会上你说「好，保温杯我来订。」另外「重做招牌」大概什么时候能好？")).toEqual({ added: [], dropped: [] });
  });

  it("多出来的数字、人名和改过的原话都标出来，漏掉的数字也提醒；用户自己说的不算", () => {
    const result = checkRephrased(message, "方琪，保温杯订 200 个，罗敏会配合。你说过「保温杯交给我」。", { people: ["方琪", "罗敏"] });
    expect(result.added).toEqual(expect.arrayContaining(["罗敏", "「保温杯交给我」"]));
    expect(result.added.some((value) => value.includes("200"))).toBe(true);
    expect(result.dropped.some((value) => value.includes("100"))).toBe(true);
    expect(checkRephrased("订保温杯", "订 200 个保温杯", { instruction: "写明 200 个" }).added).toEqual([]);
  });

  it("只发这段话和要求；模型没给内容时说明原因", async () => {
    const requestJson = vi.fn(async (..._args: unknown[]) => ({ text: "方琪，记得订保温杯。" }));
    const result = await rephraseFollowUp({}, "k", { message, instruction: "更简短", requestJson });
    expect(result.text).toBe("方琪，记得订保温杯。\n");
    const request = requestJson.mock.calls[0][2] as { userPrompt: string };
    expect(request.userPrompt).toContain(message);
    expect(request.userPrompt).toContain("更简短");
    await expect(rephraseFollowUp({}, "k", { message, instruction: "更简短", requestJson: async () => ({ text: " " }) })).rejects.toThrow("没有返回");
  });
});
