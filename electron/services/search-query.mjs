/**
 * 把用户在搜索框里输入的任意文本转成安全的 FTS5 MATCH 表达式。
 *
 * FTS5 自身有查询语法：连字符、冒号、括号、AND/OR/NOT 都会被当成运算符或列过滤，
 * 直接拼接会让「zz-no」这类输入报出「no such column: no」。这里按空白切词，
 * 每个词作为带引号的短语（内部双引号转义），并保留末尾前缀匹配；多个词之间是 AND。
 *
 * @param {string} input 用户输入
 * @returns {string} 可直接绑定到 `MATCH ?` 的表达式；无有效词时返回空串
 */
export function buildFtsQuery(input) {
  return String(input ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"*`)
    .join(" ");
}
