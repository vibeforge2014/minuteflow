/**
 * 纪要各阶段的 JSON Schema，发给支持结构化输出的模型（见 llm-capabilities.mjs）。
 *
 * 写法取各家严格模式的交集：每个对象都列出全部字段为必填、禁止额外字段，不用长度或数量约束，
 * 也不用可空类型。没有内容时填空字符串或空数组，读取侧（validateOnlineSummary）会把它们当作缺失。
 *
 * 字段顺序就是模型的书写顺序：先整理议题和证据，再列决定与行动项，最后提炼关键结论和概览，
 * 这样结论是从已经写下的事实里归纳出来的。
 */
const text = { type: "string" };
const list = (items) => ({ type: "array", items });
const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});

const evidenced = object({ text, evidenceSegmentId: text });
const actionItem = object({
  title: text,
  owner: text,
  dueDate: text,
  status: { type: "string", enum: ["todo", "in_progress", "done"] },
  evidenceSegmentIds: list(text)
});
const metric = object({
  entity: text,
  metric: text,
  value: text,
  kind: { type: "string", enum: ["actual", "target", "forecast", "baseline"] },
  evidenceSegmentId: text
});
const keyPoint = object({ text, evidenceTime: text });
export const SECTION_SCHEMA = object({
  title: text,
  format: { type: "string", enum: ["prose", "list"] },
  points: list(object({ heading: text, text, evidenceSegmentId: text })),
  table: object({ columns: list(text), rows: list(list(text)) })
});

const conclusions = {
  openQuestions: list(evidenced),
  risks: list(text),
  nextSteps: list(text),
  keyPoints: list(keyPoint),
  overview: text,
  readingOrder: list(text)
};

export const FINAL_SUMMARY_SCHEMA = object({
  topics: list(text),
  discussionSections: list(SECTION_SCHEMA),
  metrics: list(metric),
  decisions: list(evidenced),
  actionItems: list(actionItem),
  ...conclusions
});

const rolling = {
  topics: list(text),
  discussionSections: list(SECTION_SCHEMA),
  decisions: list(evidenced),
  actionItems: list(actionItem),
  ...conclusions
};
export const ROLLING_SUMMARY_SCHEMA = object(rolling);

/** 有议程时多一项：先写证据再下判断。 */
export const ROLLING_AGENDA_SCHEMA = object({
  ...rolling,
  agenda: list(object({
    index: { type: "integer" },
    evidenceSegmentId: text,
    status: { type: "string", enum: ["pending", "discussed", "settled"] }
  }))
});

export const KEY_POINTS_SCHEMA = object({ keyPoints: list(keyPoint) });

export const CHAPTER_SCHEMA = object({
  chapterTitle: text,
  facts: list(object({ heading: text, text, evidenceSegmentId: text, evidenceTime: text })),
  metrics: list(metric),
  confirmedDecisions: list(evidenced),
  pendingSuggestions: list(evidenced),
  revisions: list(evidenced),
  actionItems: list(actionItem),
  risks: list(evidenced),
  openQuestions: list(evidenced)
});

const index = { type: "integer" };

/** 「上次遗留」：先写证据再下判断。 */
export const CARRIED_OVER_SCHEMA = object({
  items: list(object({
    index,
    evidenceSegmentId: text,
    status: { type: "string", enum: ["done", "in_progress", "not_mentioned"] }
  }))
});

export const VERIFICATION_SCHEMA = object({
  unverifiedNotes: list(text),
  patch: object({
    overview: text,
    keyPointFixes: list(object({ index, text, evidenceSegmentId: text })),
    removeKeyPointIndices: list(index),
    removeSectionPoints: list(object({ section: index, point: index })),
    removeTableRows: list(object({ section: index, row: index })),
    sectionTitleFixes: list(object({ section: index, title: text, evidenceSegmentId: text })),
    sectionPointFixes: list(object({ section: index, point: index, heading: text, text, evidenceSegmentId: text })),
    removeDecisionIndices: list(index),
    addDecisions: list(evidenced),
    actionItemFixes: list(object({ index, title: text, owner: text, dueDate: text, evidenceSegmentIds: list(text) })),
    removeActionItemIndices: list(index),
    addActionItems: list(object({ title: text, owner: text, dueDate: text, evidenceSegmentIds: list(text) })),
    removeOpenQuestionIndices: list(index),
    addOpenQuestions: list(evidenced),
    removeMetricIndices: list(index),
    removeRiskIndices: list(index),
    removeNextStepIndices: list(index),
    addRisks: list(text)
  })
});

/** 读一页画面：先判断是什么，再逐条写事实。 */
export const PAGE_READING_SCHEMA = object({
  kind: { type: "string", enum: ["chart", "diagram", "whiteboard", "table", "slide", "photo"] },
  title: text,
  facts: list(text),
  table: object({ columns: list(text), rows: list(list(text)) })
});

/** 按一句话修改纪要：只列要改的条目。 */
export const SUMMARY_EDIT_SCHEMA = object({
  edits: list(object({
    action: { type: "string", enum: ["rewrite", "delete", "merge", "add"] },
    target: text,
    mergeWith: list(text),
    headline: text,
    text,
    owner: text,
    dueDate: text,
    evidence: text
  })),
  note: text
});

/** 换个说法：只有改写后的全文。 */
export const REPHRASE_SCHEMA = object({ text });

export const FINAL_COPY_SCHEMA = object({
  fixes: list(object({ index, text, evidenceSegmentId: text }))
});
