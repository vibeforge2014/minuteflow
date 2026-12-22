import { expect, it } from "vitest";
import { isMediaAssetId } from "../electron/services/media.mjs";
import { mixdownAssetId } from "../electron/services/recording-mixdown.mjs";
import { timelineMixAssetId } from "../electron/services/recording-timeline.mjs";
it("accepts import UUIDs and archived recording tracks without allowing arbitrary paths", () => {
  const id = '80f936ea-f769-478b-9f5a-4d1622109ab9';
  // `${id}:mixed` 是线上会议录音结束后生成的回放混音（0.1.67 起），播放器默认播它。
  for (const value of [id, `${id}:microphone`, `${id}:system`, `${id}:mixed`]) expect(isMediaAssetId(value)).toBe(true);
  for (const value of [null, '', '../audio', `${id}:other`, `${id}:mixed/extra`, `${id}:microphone/extra`, `${id}:system:extra`]) expect(isMediaAssetId(value)).toBe(false);
});
it("应用自己生成的回放资产 ID 都能通过校验，否则音频会 404", () => {
  const session = "80f936ea-f769-478b-9f5a-4d1622109ab9";
  expect(isMediaAssetId(mixdownAssetId(session))).toBe(true);
  expect(isMediaAssetId(timelineMixAssetId(session))).toBe(true);
  expect(isMediaAssetId(`${timelineMixAssetId(session)}/extra`)).toBe(false);
});
