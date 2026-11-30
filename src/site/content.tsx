/** 官网文案与数据：产品展示、能力卡片、规格表与政策页元信息。 */
import {
  BracketsCurly,
  Cpu,
  MagicWand,
  PlayCircle,
  Stack,
  UsersThree
} from "@phosphor-icons/react";
import productWorkspace from "../assets/product-workspace.webp";
import productMinutes from "../assets/product-minutes.webp";
import productTranscript from "../assets/product-transcript.webp";
import productVisualSummary from "../assets/product-visual-summary.webp";
import productWorkspaceDark from "../assets/product-workspace-dark.webp";
import productMinutesDark from "../assets/product-minutes-dark.webp";
import productTranscriptDark from "../assets/product-transcript-dark.webp";
import productVisualSummaryDark from "../assets/product-visual-summary-dark.webp";
import { PolicyRoute } from "./routing";

/** 实机截图展示的四个核心视图：实时双栏 / 正式纪要 / 校对与声纹 / 视觉纪要。 */
export type ShowcaseId = "live" | "minutes" | "transcript" | "visual";

/** 首页四视图真实截图展示数据。 */
export const showcaseViews: {
  id: ShowcaseId;
  tab: string;
  windowTitle: string;
  badge: string;
  title: string;
  description: string;
  points: string[];
  image: string;
  /** 深色系统外观下展示的同场景截图。 */
  imageDark: string;
  alt: string;
}[] = [
  {
    id: "live",
    tab: "实时双栏",
    windowTitle: "产品团队周会 · 双栏实时工作区",
    badge: "实时记录",
    title: "说话与导入，纪要同步成形。",
    description: "麦克风与系统音频双轨采集，左右双栏独立滚动：左侧逐句实时转写，右侧约每分钟滚动总结，并可随时针对当前会议发起 AI 问答。",
    points: ["8 秒音频块持续落盘 · 异常不丢块", "导入音频同样边转写边出滚动纪要", "悬浮录音栏与一键展开个人笔记"],
    image: productWorkspace,
    imageDark: productWorkspaceDark,
    alt: "MinuteFlow 双栏实时工作区：左侧实时转写与悬浮录音工具栏，右侧实时总结与 AI 问答输入框"
  },
  {
    id: "minutes",
    tab: "正式纪要",
    windowTitle: "项目复盘：移动端体验优化 · AI 纪要",
    badge: "已核验",
    title: "长会不漏项，每条结论可回溯。",
    description: "自动识别复盘、评审、访谈等会议类型；长会议按语义全量分章提取，高精度模式独立核验数字与责任人，点击时间戳直达原声。",
    points: ["100% 语义分章提取 · 覆盖整场讨论", "独立事实核验 · 自动标注「已核验」", "单章节局部重生成 · 锁定人工编辑"],
    image: productMinutes,
    imageDark: productMinutesDark,
    alt: "MinuteFlow 正式 AI 纪要视图：会议概览、已核验关键结论、结构化对比表与右侧 AI 问答"
  },
  {
    id: "transcript",
    tab: "校对与声纹",
    windowTitle: "项目复盘：移动端体验优化 · 会议转写",
    badge: "AI 校对",
    title: "听得清术语，认得出是谁。",
    description: "内置 5 大行业领域热词库与自定义同音别名，受控 AI 校对严守数值与否定护栏并保留原稿；本地声纹分离并行运行，跨会记忆说话人。",
    points: ["软件 / AI / 金融 / 医疗 / 法律领域热词", "自定义同音别名 · 保留原稿一键撤销", "本地声纹簿 + 单段局部重识别"],
    image: productTranscript,
    imageDark: productTranscriptDark,
    alt: "MinuteFlow 智能转写阅读视图：折叠纪要概览、AI 校对工具栏、已校对标记与发言人段落"
  },
  {
    id: "visual",
    tab: "视觉纪要",
    windowTitle: "产品团队周会 · 视觉纪要海报",
    badge: "原生排版",
    title: "一键生成可直接分享的视觉海报。",
    description: "把结构化会议结论自动编排为高可读性的原生视觉纪要，含对比表、状态卡片与重点定调；需要归档或二次编辑时，支持全格式开放导出。",
    points: ["对比表、状态卡与定调高亮自动排版", "支持 Markdown / PDF / DOCX 导出", "支持 SRT / VTT / JSON / ZIP 完整备份"],
    image: productVisualSummary,
    imageDark: productVisualSummaryDark,
    alt: "MinuteFlow 原生视觉纪要海报视图：顶部摘要横幅、方案与风险对比表、系统对接卡片"
  }
];

/** 首页 6 格能力矩阵（精炼呈现 v0.1.49 核心能力）。 */
export const capabilityCards = [
  {
    icon: <Cpu size={21} weight="duotone" />,
    title: "多引擎本地转写",
    body: "统一内置 Whisper（whisper.cpp / MLX / Python）、Apple Speech、SenseVoice、Parakeet 与 Qwen3-ASR，模型自动发现与托管下载。"
  },
  {
    icon: <MagicWand size={21} weight="duotone" />,
    title: "领域热词与安全校对",
    body: "一键勾选 5 大行业热词并添加同音别名；受控 AI 语义校对绝不篡改金额、比例与否定词，随时一键还原原稿。"
  },
  {
    icon: <UsersThree size={21} weight="duotone" />,
    title: "并行声纹分离",
    body: "转写与说话人分离并行推进，分段即时回填；支持本地声纹注册，后续会议自动识别同事声音。"
  },
  {
    icon: <BracketsCurly size={21} weight="duotone" />,
    title: "自由自带任意模型",
    body: "本地直连 Ollama，在线原生预设 DeepSeek、Claude、Gemini、OpenAI、通义千问、豆包、智谱、Kimi、MiniMax 与 New API。"
  },
  {
    icon: <PlayCircle size={21} weight="duotone" />,
    title: "歌词级回放与导入队列",
    body: "拖入 MP3、M4A、WAV、MP4 等音视频即可后台队列处理；回放归档录音时，转写段落随进度自动高亮定位。"
  },
  {
    icon: <Stack size={21} weight="duotone" />,
    title: "全文搜索与 Markdown 笔记",
    body: "SQLite FTS5 毫秒级检索会议库，支持收藏置顶、软删除恢复与独立 Markdown 笔记导入编辑。"
  }
];

/** 规格页目录（左侧锚点导航，id 与各 SpecSection 一一对应）。 */
export const specSections = [
  { id: "overview", label: "产品概览" },
  { id: "desktop", label: "桌面端" },
  { id: "ios", label: "iPhone 与 iPad" },
  { id: "intelligence", label: "转写与 AI" },
  { id: "data", label: "数据与隐私" },
  { id: "formats", label: "导入与导出" },
  { id: "requirements", label: "系统要求" }
];

/** 政策四页（定价/条款/隐私/退款）的头部元信息。 */
export const policyMeta: Record<PolicyRoute, { eyebrow: string; title: string; summary: string }> = {
  pricing: { eyebrow: "清晰定价", title: "一次购买，长期使用。", summary: "没有隐藏套餐，也没有自动续费。以人民币一次性购买 MinuteFlow 桌面版授权。" },
  terms: { eyebrow: "服务条款", title: "使用 MinuteFlow 前，请了解这些约定。", summary: "本条款说明软件许可、可接受的使用方式、交易关系和双方责任。" },
  privacy: { eyebrow: "隐私政策", title: "你的会议内容，默认留在你的设备上。", summary: "本政策说明 MinuteFlow 处理哪些信息、为什么处理，以及你可以如何联系我们行使权利。" },
  refund: { eyebrow: "退款政策", title: "购买后 7 天内，可申请退款。", summary: "如果 MinuteFlow 不适合你，可在符合以下条件时通过邮件申请，款项按原支付渠道退回。" }
};
