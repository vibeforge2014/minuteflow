/**
 * 已停用或即将停用的型号（纯函数，主进程的错误提示与设置页共用）。
 *
 * 只收录服务商官方公布的停用计划，并且只在官方地址上匹配：企业网关和其他托管平台上的
 * 同名模型有各自的停用时间。这里只给出替代型号，不替用户更换，因为新旧型号价格不同。
 * iOS 的同一套规则在 ModelCatalogService.swift 的 ModelRetirement，两端同步修改。
 *
 * Kimi K2（2026-12-23 查证）：
 *   - https://platform.kimi.com/docs/pricing/chat：计划 12 月底下线所有 K2 系列模型，没有写具体日期；
 *   - https://platform.kimi.com/docs/models：kimi-k2.6 与 kimi-k2.7-code 系列待下线，其余 K2 型号已下线；
 *   - https://platform.kimi.com/docs/changelog：下线后调用返回 404，没有自动转到新型号的说明。
 */
const RETIREMENTS = [
  {
    provider: "Kimi",
    hosts: ["api.moonshot.cn", "api.moonshot.ai"],
    replacement: "kimi-k3.1-pro",
    // 自上而下取第一个匹配；官方只公布到月份，date 不编造具体日期。
    models: [
      { pattern: /^kimi-k2\.5(?![0-9])/, date: "2026 年 8 月", retired: true },
      { pattern: /^kimi-k2(?:-|$)/, date: "2026 年 5 月", retired: true },
      { pattern: /^kimi-k2\./, date: "2026 年 12 月底", retired: false }
    ]
  }
];

function hostOf(baseUrl) {
  try {
    return new URL(String(baseUrl ?? "").trim()).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 查询档案所用型号的停用信息；没有命中返回 null。
 * retired 表示官方已确认停用；为 false 时 date 是计划时间，到期后是否真的停用以服务商为准。
 */
export function modelRetirement(profile) {
  const host = hostOf(profile?.baseUrl);
  const model = String(profile?.model ?? "").trim();
  if (!host || !model) return null;
  const rule = RETIREMENTS.find((item) => item.hosts.includes(host));
  const match = rule?.models.find((item) => item.pattern.test(model.toLowerCase()));
  if (!match) return null;
  return { provider: rule.provider, model, replacement: rule.replacement, date: match.date, retired: match.retired };
}
