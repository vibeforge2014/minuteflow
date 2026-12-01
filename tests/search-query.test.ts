import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildFtsQuery } from "../electron/services/search-query.mjs";

describe("会议搜索的 FTS5 查询构造", () => {
  it("把每个词变成带引号的前缀短语", () => {
    expect(buildFtsQuery("  采购  结果 ")).toBe('"采购"* "结果"*');
    expect(buildFtsQuery("")).toBe("");
    expect(buildFtsQuery("   ")).toBe("");
  });

  it("FTS5 运算符和特殊字符不再导致查询报错", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(title, tokenize = 'unicode61')");
    db.prepare("INSERT INTO t(title) VALUES (?)").run("zz-no-such meeting");
    db.prepare("INSERT INTO t(title) VALUES (?)").run("Q3 OKR: review");
    const search = (input: string) => db.prepare("SELECT title FROM t WHERE t MATCH ?").all(buildFtsQuery(input)).map((row) => (row as { title: string }).title);
    for (const hostile of ["zz-no", "OKR:", "a AND (", 'say "hi', "NOT", "title:x", "*", "^start"]) {
      expect(() => search(hostile)).not.toThrow();
    }
    expect(search("zz-no")).toEqual(["zz-no-such meeting"]);
    expect(search("OKR:")).toEqual(["Q3 OKR: review"]);
  });
});
