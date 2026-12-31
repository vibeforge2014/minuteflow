import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPageLines, suggestsImageReading } from "../shared/meeting-pages.mjs";
import { buildChatSources } from "../shared/meeting-chat.mjs";
import { missingNumbers } from "../shared/minutes-structure.mjs";
import { numberSummaryItems } from "../shared/summary-edits.mjs";
import { matchesGold } from "../electron/services/summary-eval.mjs";
import { loadScreensSet } from "../scripts/screens-eval/sets.mjs";
import { aggregateScreens, inventedNumbers, judgeScreens, scoreScreenAnswer, scoreScreenSummary } from "../scripts/screens-eval/score.mjs";
import { loadEditsSet } from "../scripts/edits-eval/sets.mjs";
import { aggregateEdits, scoreEdit } from "../scripts/edits-eval/score.mjs";

const root = path.resolve(__dirname, "..");
const screens = await loadScreensSet(root);
const edits = await loadEditsSet(root);
const evidenceText = (item: (typeof screens)[number], ids: string[]) => [
  ...item.meeting.transcript.filter((segment) => ids.includes(segment.id)).map((segment) => segment.text),
  ...buildPageLines(item.pages).filter((line) => ids.includes(line.id)).map((line) => line.raw)
].join("\n");

describe("画面评测集自查", () => {
  it("一半的事实只有画面上有，单靠发言答不出", () => {
    for (const item of screens) {
      const facts = item.questions.filter((question) => question.type !== "absent");
      const onPage = facts.filter((question) => question.type !== "speech");
      expect(onPage.length * 2, item.id).toBe(facts.length);
      // 会员中心与点单流程的重叠月份：发言里另有「二月」，说的是上线日期。
      for (const question of onPage.filter((entry) => entry.id !== "sa-overlap")) {
        expect(item.meeting.transcript.some((segment) => matchesGold(segment.text, question.gold)), question.id).toBe(false);
      }
    }
  });

  it("标准答案能从证据句或画面文字里读出来", () => {
    for (const item of screens) {
      for (const question of item.questions.filter((entry) => ["speech", "text"].includes(entry.type))) {
        const text = evidenceText(item, question.evidence ?? []);
        const speakers = item.meeting.transcript.filter((segment) => question.evidence?.includes(segment.id)).map((segment) => segment.speakerName);
        expect(matchesGold(`${text}\n${speakers.join(" ")}`, question.gold), question.id).toBe(true);
      }
    }
  });

  it("本机认出的数字与画面上写的一致", () => {
    for (const item of screens) for (const page of item.pages) expect(missingNumbers(page.text, item.truth), page.id).toEqual([]);
  });

  it("柱状图、流程图和排期图会建议读图，纯文字页不会", () => {
    const suggested = new Set(screens.flatMap((item) => item.pages).filter(suggestsImageReading).map((page) => page.id));
    for (const id of ["southwest-q4-cities", "push-arch-flow", "store-app-funnel", "store-app-schedule"]) expect(suggested.has(id), id).toBe(true);
    for (const id of ["southwest-q4-q1-plan", "push-arch-bench"]) expect(suggested.has(id), id).toBe(false);
  });
});

describe("画面评测打分", () => {
  const [item] = screens;
  const sources = buildChatSources(buildPageLines(item.pages));
  const question = item.questions.find((entry) => entry.id === "sw-rebate")!;

  it("答案、页面引用和编造的数字分开看", () => {
    expect(scoreScreenAnswer({ content: "返点从 8% 调到 6% [P3]。", sources }, question, item.truth)).toMatchObject({ correct: true, citedSegment: true, invented: [] });
    expect(scoreScreenAnswer({ content: "调到 6% [P1]，一年省 37 万。", sources }, question, item.truth)).toMatchObject({ correct: true, citedSegment: false, invented: ["37 万"] });
    expect(inventedNumbers("1. 目标 480 万元 [P2]\n2. 02:15 提到过", item.truth)).toEqual([]);
  });

  it("纪要里的画面事实要写进去，出处还要指对页", () => {
    const summary = { keyPoints: ["渠道返点从 8% 调到 6%", "蓉城物流合同 210 万元"], pageEvidence: [{ text: "渠道返点从 8% 调到 6%", pageId: "page:southwest-q4-q1-plan" }] };
    expect(scoreScreenSummary(summary, item.questions, item.truth)).toEqual({ facts: 5, found: 2, cited: 1, invented: [] });
    expect(scoreScreenSummary({ risks: ["滇池酒店 2 月 8 日到期"] }, item.questions, item.truth).found).toBe(0);
  });

  it("读图没有明显多答对，或拖累了其他题，就只发文字", () => {
    const rows = (visual: number, speech = 1) => aggregateScreens([
      ...Array.from({ length: 10 }, (_, index) => ({ type: "visual", score: { correct: index < visual, citedSegment: true, invented: [], invalidCitations: 0 } })),
      ...Array.from({ length: 10 }, (_, index) => ({ type: "speech", score: { correct: index < speech * 10, citedSegment: true, invented: [], invalidCitations: 0 } }))
    ]);
    expect(judgeScreens({ text: rows(4), image: rows(9) })).toEqual({ noInventedNumbers: true, pageCitation: true, imageReading: true });
    expect(judgeScreens({ text: rows(8), image: rows(9) }).imageReading).toBe(false);
    expect(judgeScreens({ text: rows(4), image: rows(9, 0.8) }).imageReading).toBe(false);
    expect(judgeScreens({ text: rows(4) }, ["37 万"])).toEqual({ noInventedNumbers: false, pageCitation: true, imageReading: null });
  });
});

describe("改纪要评测", () => {
  const all = edits.flatMap((meeting) => meeting.edits.map((edit) => ({ meeting, edit })));
  const nothing = { edits: [], note: "", keptLocked: 0 };

  it("20 条要求，编号都对得上；什么都不改时，只有「做不到的要求」算做到", () => {
    expect(all).toHaveLength(20);
    for (const { meeting, edit } of all) {
      const refs = new Set(numberSummaryItems(meeting.summary).map((item) => item.ref));
      for (const ref of edit.touch ?? []) expect(refs.has(ref), `${edit.id} ${ref}`).toBe(true);
      const score = scoreEdit(meeting.summary, nothing, edit);
      expect(score.completed, edit.id).toBe(Boolean(edit.expectNone));
      expect(score.changed).toEqual([]);
    }
  });

  it("动了没点名的条目、多加了一条，都单独记下", () => {
    const { meeting, edit } = all.find((entry) => entry.edit.id === "bl-owner")!;
    const [, second, third] = meeting.summary.actionItems;
    const change = (item: typeof second, owner: string) => ({ id: item.id, action: "rewrite", field: "actionItems", before: [{ ...item, text: item.title }], after: { text: item.title, owner, dueDate: item.dueDate }, source: { kind: "manual" } });
    const good = scoreEdit(meeting.summary, { edits: [change(third, "何俊")] }, edit);
    expect(good).toMatchObject({ completed: true, changed: [], extra: [] });
    const bad = scoreEdit(meeting.summary, { edits: [change(third, "何俊"), change(second, "何俊"), { id: "x", action: "add", field: "risks", before: [], after: { text: "新的风险" }, source: { kind: "manual" } }] }, edit);
    expect(bad).toMatchObject({ completed: true, changed: ["A2"], extra: ["新增 risks"] });
    expect(aggregateEdits([good, bad])).toMatchObject({ changed: 1, extra: 1, completed: 1 });
  });
});
