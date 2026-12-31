/** 定价、条款、隐私、退款等政策页。 */
import { ArrowUpRight, Check } from "@phosphor-icons/react";
import { PolicyRoute, siteHref, desktopDownloadHref } from "./routing";
import { policyMeta } from "./content";

/** 政策页骨架：头部元信息 + 左侧政策导航 + 对应内容组件。 */
export function PolicyPage({ route }: { route: PolicyRoute }) {
  const meta = policyMeta[route];
  return (
    <main id="main-content" className="policy-page" tabIndex={-1}>
      <header className="policy-hero">
        <span className="section-kicker">{meta.eyebrow}</span>
        <h1>{meta.title}</h1>
        <p>{meta.summary}</p>
        {route !== "pricing" && <small>生效日期：{route === "privacy" ? "2026 年 12 月 23 日" : "2026 年 8 月 3 日"}</small>}
      </header>
      <div className="policy-layout">
        <aside className="policy-index" aria-label="政策页面">
          <a href={siteHref("/pricing/")} aria-current={route === "pricing" ? "page" : undefined}>定价</a>
          <a href={siteHref("/terms/")} aria-current={route === "terms" ? "page" : undefined}>服务条款</a>
          <a href={siteHref("/privacy/")} aria-current={route === "privacy" ? "page" : undefined}>隐私政策</a>
          <a href={siteHref("/refund/")} aria-current={route === "refund" ? "page" : undefined}>退款政策</a>
        </aside>
        {route === "pricing" ? <PricingContent /> : route === "terms" ? <TermsContent /> : route === "privacy" ? <PrivacyContent /> : <RefundContent />}
      </div>
    </main>
  );
}

/** 定价页内容：¥99 一次性购买价格卡 + 付款/授权/购买前说明。 */
export function PricingContent() {
  return <article className="policy-document pricing-document">
    <section className="price-card">
      <div><span>MinuteFlow 桌面版</span><h2><b>¥99</b> 人民币</h2><p>一次性付费，不自动续费</p></div>
      <ul><li><Check size={18} weight="bold" /> 完整桌面会议工作台</li><li><Check size={18} weight="bold" /> 本地录音、笔记与会议库</li><li><Check size={18} weight="bold" /> 自带模型或配置第三方 AI 服务</li><li><Check size={18} weight="bold" /> 7 天退款申请期</li></ul>
      <a className="site-button site-button--primary" href={siteHref("/buy/")}>立即购买 <ArrowUpRight size={16} /></a>
      <a className="price-card__secondary" href={desktopDownloadHref()} target="_blank" rel="noreferrer">先下载试用（免费版可录音与记笔记）</a>
    </section>
    <section><h2>付款与交付</h2><p>价格为人民币 99 元，支持微信支付与支付宝扫码付款，由绍兴市臻书科技有限公司（zensoft.top）直接收款。付款成功后，购买页会立即显示激活码；在应用中输入激活码即完成授权，无需注册账户。</p></section>
    <section><h2>授权范围</h2><p>购买后获得 MinuteFlow 桌面版的个人使用授权，可在最多 2 台你个人拥有的设备上激活使用。授权不包含第三方模型、云端转写或 API 的使用费用；如果你自行配置此类服务，相关费用由对应服务商收取。</p></section>
    <section><h2>购买前说明</h2><p>请先确认设备满足系统要求。当前支持 macOS 14.2+ 与 Windows 10 22H2+。购买即表示你同意我们的服务条款、隐私政策与退款政策。</p></section>
  </article>;
}

/** 服务条款内容：销售主体、购买支付、许可、责任等八节。 */
export function TermsContent() {
  return <article className="policy-document">
    <section><h2>1. 适用范围与销售主体</h2><p>本条款适用于 MinuteFlow 软件及官网。MinuteFlow 由位于中国的个人开发者运营。联系邮箱：<a href="mailto:xhdp123@126.com">xhdp123@126.com</a>；联系电话：<a href="tel:+8618705850056">+86 187 0585 0056</a>。</p></section>
    <section><h2>2. 购买与支付</h2><p>订单通过官网购买页完成，支持微信支付与支付宝扫码付款，由绍兴市臻书科技有限公司直接收款。付款成功后发放激活码，激活码可在最多 2 台你个人拥有的设备上使用。支付通道本身的服务条款以微信支付及支付宝的相应协议为准。</p></section>
    <section><h2>3. 软件许可</h2><p>完成付款后，你获得一项个人、非独占、不可转让的 MinuteFlow 使用许可。你可以在本人拥有或控制的兼容设备上安装使用，但不得转售、出租、破解授权机制，或在法律禁止的范围外反向工程软件。</p></section>
    <section><h2>4. 用户责任</h2><p>你应确保录音和处理会议内容具有必要的知情同意与合法依据，并妥善保护设备、会议数据及第三方 API 凭据。不得使用 MinuteFlow 侵犯他人隐私、知识产权或从事违法活动。</p></section>
    <section><h2>5. 第三方服务</h2><p>你可以自行配置转写或 AI 服务商。此类服务由第三方独立提供，其可用性、费用和数据处理规则由对应服务商负责。MinuteFlow 不会代你向第三方提交内容，除非你主动完成配置并发起相关功能。</p></section>
    <section><h2>6. 更新、可用性与免责声明</h2><p>我们可能提供错误修复、安全更新和功能改进。软件按“现状”和“可用”基础提供；在法律允许的最大范围内，不保证转写或 AI 输出完全准确。重要决策前请人工核对会议内容。</p></section>
    <section><h2>7. 责任限制</h2><p>在适用法律允许的范围内，我们对间接、附带或后果性损失不承担责任。因本产品产生的累计责任不超过你为 MinuteFlow 支付的金额；法律不得排除或限制的责任不受此限制。</p></section>
    <section><h2>8. 终止与法律</h2><p>严重违反本条款可能导致许可终止。条款适用中华人民共和国法律，但不影响你所在地法律赋予且不可放弃的消费者权利。争议应先通过上述联系方式友好协商。</p></section>
  </article>;
}

/** 隐私政策内容：本地数据、第三方服务、系统语音识别、付款信息等九节。 */
export function PrivacyContent() {
  return <article className="policy-document">
    <section><h2>1. 谁负责处理信息</h2><p>MinuteFlow 由位于中国的个人开发者运营。隐私问题或权利请求请发送至 <a href="mailto:xhdp123@126.com">xhdp123@126.com</a>，或致电 <a href="tel:+8618705850056">+86 187 0585 0056</a>。</p></section>
    <section><h2>2. 本地会议数据</h2><p>会议录音、逐字稿、笔记、纪要、行动项、收录的画面与照片，以及应用设置，默认存储在你的设备上。收录画面时只读取你选定的窗口；画面与照片里的文字由操作系统在本机识别，照片存入会议时会去掉位置等拍摄信息。我们不会运营一个用于收集这些内容的 MinuteFlow 云端账户或同步服务。卸载软件前请自行导出需要保留的数据。</p></section>
    <section><h2>3. 你主动配置的第三方服务</h2><p>当你配置并使用第三方转写或 AI 服务时，完成请求所需的音频、文本或提示词会直接发送给你选择的提供商。文本可能包括会议标题、参与者、目标、议程、笔记、逐字稿、画面与照片中识别出的文字、已有纪要和术语。处理行为受该提供商的隐私政策约束。API 凭据保存在设备的安全存储中。</p><p>画面与照片的图片本身默认不发送。只有当你选择「让模型看图」、选定要发送的页面，并同意发给所示的服务时，这些图片才会连同图中识别出的文字、会议标题和前后约一分钟的逐字稿发送给该提供商。</p><p>在 iPhone 与 iPad 上，首次向某个服务发送会议内容前，应用会说明发送的内容与接收方，经你同意后才发送；更换服务会重新询问。你可以随时在「设置 → 第三方 AI 授权」中撤回，撤回后不再发送新的内容，已发送的内容由对应提供商处理。</p></section>
    <section><h2>4. Apple 语音识别</h2><p>选择 Apple 语音识别时，转写由操作系统提供。在 iPhone 与 iPad 上，根据语言和设备情况，音频可能发送至 Apple 的服务器处理。在 Mac 上默认只在本机识别，仅在你打开「使用 Apple 在线识别」后，音频才会发送给 Apple。桌面版 0.1.73 及更早版本在系统不支持所选语言的本机识别时，音频也可能发送给 Apple，请更新到 0.1.74 或更高版本。Apple 对这些内容的处理受其隐私政策约束。</p></section>
    <section><h2>5. 购买与付款信息</h2><p>支付由微信支付与支付宝通道处理，我们不会接触或存储你的银行卡、支付账户等敏感资料。为履行许可、提供支持与处理退款，我们会保留订单编号、支付渠道、金额、时间与对应激活码的必要记录。相关处理同时受微信支付与支付宝的隐私政策约束。</p></section>
    <section><h2>6. 官网与支持</h2><p>本静态官网不要求登录，也不设置产品分析或广告跟踪 Cookie。托管服务可能为安全与运行目的处理常规访问日志。当你通过邮件或电话联系我们时，我们会处理你提供的联系方式、问题内容和必要的订单信息，以回应请求、排查故障或履行法律义务。</p></section>
    <section><h2>7. 保存、安全与披露</h2><p>本地内容的保存期限由你决定。支持记录仅在处理请求、履行交易和法律义务所需期间保存。除受托服务商、法律要求或保护合法权利所必需的情形外，我们不会出售或披露你的个人信息。</p></section>
    <section><h2>8. 你的权利</h2><p>根据适用法律，你可以请求访问、更正或删除我们持有的个人信息，或对特定处理提出异议。请通过上述邮箱联系；我们可能需要核验身份。设备上的本地数据可由你直接在应用内管理或删除。</p></section>
    <section><h2>9. 政策更新</h2><p>如处理方式或法律要求发生变化，我们会更新本页并标注新的生效日期。重大变化会以合理方式提示。</p></section>
  </article>;
}

/** 退款政策内容：7 天保证、申请方式、条件与例外。 */
export function RefundContent() {
  return <article className="policy-document">
    <section className="refund-highlight"><h2>7 天退款保证</h2><p>自首次购买完成之日起 7 个自然日内，你可以申请退回 MinuteFlow 的一次性购买款项。</p></section>
    <section><h2>如何申请</h2><p>发送邮件至 <a href="mailto:xhdp123@126.com">xhdp123@126.com</a>，附上激活码或购买页显示的订单信息。我们核实后会通过微信支付或支付宝按原路退回款项。</p></section>
    <section><h2>适用条件</h2><p>申请需在 7 天期限内提交。退款按原支付渠道退回，实际到账时间由微信支付、支付宝及银行决定。退款完成后，对应激活码将被撤销，软件许可随之终止。</p></section>
    <section><h2>例外情况</h2><p>法律允许时，对于欺诈、滥用退款机制、已发起拒付或无法验证的订单，我们可能拒绝退款。由第三方 API、模型或其他服务商收取的费用不属于 MinuteFlow 购买款，无法通过本政策退还。</p></section>
    <section><h2>法定消费者权利</h2><p>本政策不限制适用法律赋予你的强制性消费者权利。如当地法律规定更长的撤销期、退款权或其他救济，以该法律为准。</p></section>
  </article>;
}
