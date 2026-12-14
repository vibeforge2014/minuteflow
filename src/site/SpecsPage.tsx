/** 规格页：系统要求、性能指标、功能对比表。 */
import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  BracketsCurly,
  CheckCircle,
  ClockCountdown,
  CloudSlash,
  Desktop,
  DeviceMobile,
  FileText,
  HardDrive,
  LockKey,
  MagicWand,
  Microphone,
  ShieldCheck,
  Sparkle,
  Stack,
  Translate,
  Waveform
} from "@phosphor-icons/react";
import { desktopDownloadHref } from "./routing";
import { specSections } from "./content";

/**
 * 规格页：左侧锚点目录 + 七个章节（概览/桌面端/iOS/转写与AI/数据与隐私/导入导出/系统要求）。
 * 支持 #/specs/<section> 深链直滚；滚动时目录联动高亮当前章节。
 */
export function SpecsPage() {
  const [activeSection, setActiveSection] = useState("overview");

  // 进入页面时处理深链（#/specs/<id>），等一帧让布局完成再滚动定位。
  useEffect(() => {
    const requestedSection = window.location.hash.split("/")[2];
    if (!specSections.some(({ id }) => id === requestedSection)) return;
    window.requestAnimationFrame(() => {
      document.getElementById(requestedSection)?.scrollIntoView({ behavior: "auto", block: "start" });
    });
  }, []);

  // 滚动监听：把「顶部已滚过 150px 的最后一个章节」视为当前章节，驱动目录高亮。
  useEffect(() => {
    const onScroll = () => {
      const candidates = specSections
        .map(({ id }) => ({ id, element: document.getElementById(id) }))
        .filter((item): item is { id: string; element: HTMLElement } => Boolean(item.element));
      const current = [...candidates].reverse().find(({ element }) => element.getBoundingClientRect().top <= 150);
      if (current) setActiveSection(current.id);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <main className="spec-page" id="main-content" tabIndex={-1}>
      <section className="spec-hero">
        <span className="eyebrow-chip"><FileText size={15} weight="fill" /> 产品规格</span>
        <h1>功能边界，<br />清清楚楚。</h1>
        <p>从多引擎本地转写、领域热词校对、说话人声纹分离到多阶段核验纪要，一页了解 MinuteFlow 当前版本的完整能力。</p>
        <div className="spec-hero__meta">
          <span><CheckCircle size={17} weight="fill" /> 已发布并签名公证</span>
          <span><Stack size={17} weight="fill" /> 本地优先架构</span>
          <span><Translate size={17} weight="fill" /> 中文 / 中英混合优先</span>
        </div>
      </section>

      <div className="spec-layout">
        <aside className="spec-sidebar" aria-label="规格章节">
          <span>页面目录</span>
          {specSections.map((section) => (
            <a
              key={section.id}
              href={`#/specs/${section.id}`}
              className={activeSection === section.id ? "is-active" : ""}
              aria-current={activeSection === section.id ? "location" : undefined}
              onClick={(event) => {
                event.preventDefault();
                window.history.replaceState(null, "", `#/specs/${section.id}`);
                document.getElementById(section.id)?.scrollIntoView({
                  block: "start",
                  behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
                });
              }}
            >
              {section.label}
            </a>
          ))}
        </aside>

        <div className="spec-content">
          <SpecSection
            id="overview"
            index="01"
            kicker="产品概览"
            title="一份围绕会议持续生长的文档"
            intro="MinuteFlow 是本地优先的跨平台会议工作台，把双轨录音、音频导入、智能转写校对、声纹分离、核验纪要与 AI 问答统一在同一份文档里。"
          >
            <div className="spec-summary-grid">
              <SpecMetric icon={<Desktop />} label="桌面端" value="macOS + Windows" />
              <SpecMetric icon={<DeviceMobile />} label="移动端" value="iPhone + iPad" />
              <SpecMetric icon={<ClockCountdown />} label="滚动纪要" value="默认约每 60 秒" />
              <SpecMetric icon={<LockKey />} label="数据策略" value="默认只存本地" />
            </div>
            <SpecTable rows={[
              ["产品形态", "Electron 桌面应用（macOS 已公证支持应用内自动更新，Windows x64 安装包）；原生 SwiftUI iOS / iPadOS 应用"],
              ["首发语言", "简体中文；重点优化中文与中英混合会议"],
              ["核心工作流", "录音 / 拖拽导入 → 多引擎转写 → 热词与 AI 校对 → 声纹分离 → 滚动 & 正式核验纪要 → 视觉海报 / 导出"],
              ["账号要求", "无需云端账号，离线可完成录音、笔记、本地转写与检索"],
              ["授权方式", "桌面版个人授权 ¥99，最多激活 2 台个人设备，7 天退款保证"]
            ]} />
          </SpecSection>

          <SpecSection
            id="desktop"
            index="02"
            kicker="桌面端"
            title="为长时间会议设计的完整工作区"
            intro="现场录音与导入音频共用双栏实时工作区，会后自动切入轻量正式纪要与阅读层级转写视图，右侧随时唤出会议 AI 问答。"
          >
            <FeatureRows rows={[
              { icon: <Microphone />, title: "双轨录音与防丢块补转", body: "分别采集麦克风与桌面系统音频；8 秒音频块持续安全落盘，模型未就绪或短暂异常时自动排队补转不丢段。", badge: "Windows / macOS" },
              { icon: <Waveform />, title: "AI 校对与声纹识别", body: "内置 5 大领域热词与自定义同音别名；受控 AI 语义校对严守数值/否定护栏并留存原稿；后台并行声纹分离与本地声纹簿跨会匹配。", badge: "支持局部重识别" },
              { icon: <Sparkle />, title: "多阶段核验纪要与视觉海报", body: "自动识别会议类型，长会议 100% 语义分章提取并独立事实核验；支持单章节重生成、原文时间戳回链与一键原生视觉纪要海报。", badge: "已核验 + 海报" },
              { icon: <FileText />, title: "可编辑文档与 Markdown 笔记", body: "个人笔记完整保留 Markdown 源码并支持 .md 导入；归档音频播放器支持歌词式段落高亮联动。", badge: "自动保存" },
              { icon: <Stack />, title: "资料库与会议 AI 问答", body: "SQLite FTS5 全文搜索、收藏、软删除恢复；围绕当前会议纪要与转写直接提问并可按时间戳回看原声。", badge: "SQLite / FTS5" }
            ]} />
          </SpecSection>

          <SpecSection
            id="ios"
            index="03"
            kicker="iPhone 与 iPad"
            title="原生、随身，并尊重系统边界"
            intro="iOS 1.2 换上全新的会议流与录音球舞台，并带来与桌面端同源的会议库、纪要流水线、转写校对与多格式导出；针对移动场景做了后台稳录与断档补转。"
          >
            <div className="ios-callout">
              <ShieldCheck size={25} weight="duotone" />
              <div>
                <strong>清晰的录音边界</strong>
                <p>iOS 版仅录制麦克风，不会暗示或尝试捕获其他 App 的受保护系统音频。</p>
              </div>
            </div>
            <SpecTable rows={[
              ["最低系统", "iOS / iPadOS 18+"],
              ["界面", "无标签栏的会议流，每场会议带一条发言声纹，点开放大成会议空间；纪要、转写、问答左右滑动切换。iPad 横屏纪要与转写并排，问答在侧边检查器中"],
              ["录音", "录音球原地展开为全屏录音舞台（实时声纹、逐句转写、一键标记时刻），下拉收成顶部胶囊，边录边看其他会议"],
              ["会议库", "主题书架（改名、换色、批量移入）；按收藏 / 今天 / 本周 / 更早分组；多关键词搜索与命中高亮"],
              ["新建会议", "团队周会、项目复盘、用户访谈、一对一沟通模板，可直接创建并开始录音"],
              ["AI 纪要", "四种纪要模板与快速 / 标准 / 高精度三档；自动识别会议类型，长会议分章提炼，高精度档独立事实核验"],
              ["转写编辑", "AI 校对（保留原稿，一键恢复）、查找替换、拆分与合并段落、发言人改名与合并、存疑片段筛选"],
              ["术语与热词", "术语表与内置行业热词库，与桌面端同源，用于实时录音、导入与远程 Whisper"],
              ["回放与问答", "拖动声纹时间轴定位，前后 15 秒跳转、0.75–3× 倍速；AI 问答附原文时间戳，点按即回放"],
              ["后台与恢复", "支持后台连续录音、通话/Siri 中断自动恢复、停录后断档补转；同一场会议可继续录音，麦克风长时间无声时提醒"],
              ["本地数据", "SwiftData；可设置录音保留期限，意外中断的会议下次启动时标记"],
              ["内置转写", "Apple Speech；可选远程 Whisper 兼容接口"],
              ["模型密钥", "Keychain"],
              ["移动端导出", "Markdown、TXT、PDF、Word、SRT、VTT、JSON、原始音频、视觉纪要图与完整备份包"],
              ["音频采集", "仅麦克风"]
            ]} />
          </SpecSection>

          <SpecSection
            id="intelligence"
            index="04"
            kicker="转写与 AI"
            title="模型由你选择，质量层层把关"
            intro="所有新生成的纪要、校对与问答均由你配置的本地或在线模型产出，不混入规则凑数；未配置远程服务时不向外部发送任何会议内容。"
          >
            <div className="provider-grid">
              <div>
                <span className="provider-grid__icon"><HardDrive size={22} /></span>
                <h3>本地转写</h3>
                <p>Whisper（whisper.cpp / MLX / Python）、Apple Speech、SenseVoice、Parakeet、Qwen3-ASR</p>
              </div>
              <div>
                <span className="provider-grid__icon"><BracketsCurly size={22} /></span>
                <h3>远程转写</h3>
                <p>OpenAI Whisper、New API 及兼容音频接口</p>
              </div>
              <div>
                <span className="provider-grid__icon"><Sparkle size={22} /></span>
                <h3>本机与在线总结</h3>
                <p>Ollama 本地模型；DeepSeek、Claude、Gemini、OpenAI、通义千问、豆包、智谱、Kimi、MiniMax、New API</p>
              </div>
              <div>
                <span className="provider-grid__icon"><MagicWand size={22} /></span>
                <h3>热词与事实核验</h3>
                <p>5 大行业热词、自定义同音别名、受控语义校对与高精度独立事实核验</p>
              </div>
            </div>
            <SpecTable rows={[
              ["转录上下文", "中英混合识别、5 大行业领域热词、自定义术语同音别名、单段局部重识别"],
              ["总结输入", "会议主题、参会人、个人笔记、转写逐字稿与长会语义分章上下文"],
              ["更新策略", "会中默认每 60 秒滚动更新，导入音频达阈值即刻出稿；会后按需生成正式纪要与视觉海报"],
              ["冲突保护", "支持单章节局部重生成，手动锁定内容与文档版本保护"],
              ["连接测试", "保存模型前可验证服务地址、模型名与凭据，支持识别 Base URL 自动套用预设"]
            ]} />
          </SpecSection>

          <SpecSection
            id="data"
            index="05"
            kicker="数据与隐私"
            title="默认本地，联网透明"
            intro="本地存储不是离线模式下的退路，而是产品的默认架构。远程能力是由用户明确开启的可选项。"
          >
            <FeatureRows rows={[
              { icon: <HardDrive />, title: "本地资料库", body: "会议、逐字稿、声纹簿、笔记、索引与录音默认保存在应用数据目录。", badge: "默认" },
              { icon: <LockKey />, title: "安全凭据", body: "桌面端使用系统安全存储（safeStorage），iOS 使用 Keychain 保存第三方 API 凭据。", badge: "密钥不入文档" },
              { icon: <CloudSlash />, title: "无静默上传", body: "未配置远程模型时不上传会议内容；配置后仅向所选服务发送对应任务所需输入。", badge: "用户控制" },
              { icon: <ShieldCheck />, title: "可管理保留周期", body: "可设置录音保留周期；删除使用软删除机制，避免误操作造成即时丢失。", badge: "可恢复" }
            ]} />
          </SpecSection>

          <SpecSection
            id="formats"
            index="06"
            kicker="导入与导出"
            title="信息进得来，也带得走"
            intro="拖拽或选择常见音视频文件即可进入非阻塞导入队列，处理期间仍可正常浏览其他会议；支持多格式开放导出。"
          >
            <div className="format-columns">
              <div>
                <span>可导入</span>
                <div>{["MP3", "M4A", "WAV", "FLAC", "OGG", "WebM", "MP4", "MOV", "Markdown (.md)"].map((item) => <b key={item}>{item}</b>)}</div>
              </div>
              <div>
                <span>桌面端可导出</span>
                <div>{["Markdown", "PDF", "DOCX", "SRT", "VTT", "JSON", "ZIP"].map((item) => <b key={item}>{item}</b>)}</div>
              </div>
              <div>
                <span>iPhone / iPad 可导出</span>
                <div>{["Markdown", "TXT", "PDF", "Word", "SRT", "VTT", "JSON", "原始音频", "视觉纪要图", "备份包"].map((item) => <b key={item}>{item}</b>)}</div>
              </div>
            </div>
          </SpecSection>

          <SpecSection
            id="requirements"
            index="07"
            kicker="系统要求"
            title="当前版本支持范围"
            intro="macOS 发布包已完成 Developer ID 签名与 Apple 公证，支持应用内静默更新；Windows 提供标准 x64 安装程序。"
          >
            <SpecTable rows={[
              ["macOS", "14.2 或更高版本（Apple Silicon 签名公证，支持应用内自动更新）"],
              ["Windows", "Windows 10 22H2 或更高版本（Windows x64 安装包）"],
              ["iPhone / iPad", "iOS / iPadOS 18 或更高版本"],
              ["桌面运行时", "Electron"],
              ["本地模型", "支持自动发现与托管下载，音频与转写工具随应用引导就绪"],
              ["远程服务", "可选，由用户自行提供兼容服务地址与 API 凭据"]
            ]} />
            <div className="spec-endcap">
              <div>
                <span>准备好亲自试试了吗？</span>
                <strong>下载桌面版，用本地工作台开启下一场会议。</strong>
              </div>
              <a className="site-button site-button--primary" href={desktopDownloadHref()} target="_blank" rel="noreferrer">
                下载桌面版 <ArrowUpRight size={16} weight="bold" />
              </a>
            </div>
          </SpecSection>
        </div>
      </div>
    </main>
  );
}

/** 规格页章节骨架：编号 + kicker + 标题 + 引言 + 内容体（id 供锚点定位）。 */
export function SpecSection({
  id,
  index,
  kicker,
  title,
  intro,
  children
}: {
  id: string;
  index: string;
  kicker: string;
  title: string;
  intro: string;
  children: React.ReactNode;
}) {
  return (
    <section className="spec-section" id={id}>
      <div className="spec-section__heading">
        <span>{index}</span>
        <div>
          <small>{kicker}</small>
          <h2>{title}</h2>
          <p>{intro}</p>
        </div>
      </div>
      <div className="spec-section__body">{children}</div>
    </section>
  );
}

/** 规格页指标卡（图标 + 标签 + 值）。 */
export function SpecMetric({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="spec-metric">
      <span>{icon}</span>
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
}

/** 规格页键值表格（label → value 两列行）。 */
export function SpecTable({ rows }: { rows: string[][] }) {
  return (
    <div className="spec-table">
      {rows.map(([label, value]) => (
        <div className="spec-table__row" key={label}>
          <strong>{label}</strong>
          <span>{value}</span>
        </div>
      ))}
    </div>
  );
}

/** 特性行列表（图标 + 标题 + 描述 + 角标）。 */
export function FeatureRows({
  rows
}: {
  rows: { icon: React.ReactNode; title: string; body: string; badge: string }[];
}) {
  return (
    <div className="feature-rows">
      {rows.map((row) => (
        <div className="feature-row" key={row.title}>
          <span className="feature-row__icon">{row.icon}</span>
          <div><strong>{row.title}</strong><p>{row.body}</p></div>
          <b>{row.badge}</b>
        </div>
      ))}
    </div>
  );
}
