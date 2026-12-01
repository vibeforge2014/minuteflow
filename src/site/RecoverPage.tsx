/** 找回激活码。 */
import { useState } from "react";
import { CheckCircle } from "@phosphor-icons/react";
import { siteHref } from "./routing";
import { licenseApiRoot } from "./license-api";

/** 找回页：输入购买邮箱 → 服务端把 active 激活码发回该邮箱（防枚举：无论是否命中都是同一句成功文案）。 */
export function RecoverPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");

  async function sendRecovery() {
    const trimmed = email.trim();
    if (!trimmed) {
      setError("请输入购买时填写的邮箱地址。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${licenseApiRoot()}/api/license/recover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmed })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError(payload?.error ?? "发送失败，请稍后重试。");
        return;
      }
      setDone(true);
    } catch {
      setError("暂时无法连接服务，请检查网络后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="main-content" className="buy-page" tabIndex={-1}>
      <header className="buy-hero">
        <span className="section-kicker">激活码找回</span>
        <h1>激活码丢了？邮件找回。</h1>
        <p>输入购买时填写的邮箱，我们会把名下所有有效激活码发送到该邮箱。忘记邮箱或未填写，请联系 xhdp123@126.com。</p>
      </header>
      <div className="buy-card">
        {done ? (
          <div className="buy-license">
            <CheckCircle size={34} weight="fill" aria-hidden />
            <strong>请求已提交</strong>
            <p className="buy-status">如果该邮箱有购买记录，激活码邮件已发出，请查收（别忘检查垃圾箱）。</p>
            <button type="button" className="site-button site-button--ghost" onClick={() => setDone(false)}>
              换一个邮箱再试
            </button>
          </div>
        ) : (
          <div className="buy-email buy-email--block">
            <label htmlFor="recover-email">购买邮箱</label>
            <input
              id="recover-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              maxLength={254}
              disabled={busy}
              onChange={(event) => setEmail(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void sendRecovery();
              }}
            />
            <button type="button" className="site-button site-button--primary" disabled={busy} onClick={() => void sendRecovery()}>
              {busy ? "发送中…" : "发送激活码邮件"}
            </button>
          </div>
        )}
        {error && <p className="buy-error" role="alert">{error}</p>}
        <p className="buy-legal">
          每个邮箱每小时最多请求 3 次 ·{" "}
          <a href={siteHref("/buy/")}>返回购买页</a>
        </p>
      </div>
    </main>
  );
}
