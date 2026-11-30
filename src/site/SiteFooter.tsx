/** 官网页脚。 */
import { GithubLogo } from "@phosphor-icons/react";
import { BrandMark } from "../components/BrandMark";
import { siteHref, desktopDownloadHref } from "./routing";

/** 全站页脚：品牌、全量链接与版权行。 */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer__brand">
        <BrandMark className="site-brand__mark" size={29} />
        <div><strong>MinuteFlow</strong><span>让每一次讨论，都有清晰的下一步。</span></div>
      </div>
      <div className="site-footer__links">
        <a href={siteHref("/")}>产品</a>
        <a href={siteHref("/#/specs")}>规格</a>
        <a href={siteHref("/pricing/")}>定价</a>
        <a href={siteHref("/terms/")}>服务条款</a>
        <a href={siteHref("/privacy/")}>隐私政策</a>
        <a href={siteHref("/refund/")}>退款政策</a>
        <a href={desktopDownloadHref()} target="_blank" rel="noreferrer">下载桌面版</a>
        <a href="https://github.com/vibeforge2014/minuteflow" target="_blank" rel="noreferrer">
          <GithubLogo size={16} /> GitHub
        </a>
      </div>
      <p>
        © 2026 绍兴市臻书科技有限公司 · 版权所有 ·{" "}
        <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">
          浙ICP备2026072549号
        </a>
      </p>
    </footer>
  );
}
