/** 购买页：微信扫码 / 支付宝跳转、订单轮询与激活码展示。 */
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Check, CheckCircle, Copy, QrCode, Sparkle, WechatLogo } from "@phosphor-icons/react";
import { siteHref } from "./routing";
import { licenseApiRoot, BuyChannel, BuyOrder } from "./license-api";

/** 购买页：扫码收银台。订单金额由服务端固定（¥99），页面只负责发起与轮询。 */
export function BuyPage() {
  const [channels, setChannels] = useState<{ wechat: boolean; alipay: boolean; mock: boolean } | null>(null);
  const [priceFen, setPriceFen] = useState(9_900);
  const [loadError, setLoadError] = useState(false);
  const [order, setOrder] = useState<BuyOrder | null>(null);
  const [qrSrc, setQrSrc] = useState("");
  const [busyChannel, setBusyChannel] = useState<BuyChannel | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  // 每个订单只盯一次发信结果，避免重试中的 setOrder 重新触发轮询。
  const emailWatchRef = useRef<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // 折扣码（ZenSoft 管理后台生成）：仅服务端校验与计价，这里只保存应用结果。
  const [discountsReady, setDiscountsReady] = useState(false);
  const [discount, setDiscount] = useState<{ code: string; listAmountFen: number; amountFen: number; discountFen: number } | null>(null);
  const [discountInput, setDiscountInput] = useState("");
  const [discountBusy, setDiscountBusy] = useState(false);
  const [discountError, setDiscountError] = useState("");
  // 选填购买邮箱：随订单存到服务端，用于激活码找回；本地记住，下次购买免填。
  const [email, setEmail] = useState(() => {
    try { return window.localStorage.getItem("mf:buy-email") ?? ""; } catch { return ""; }
  });

  // 回跳续单：支付宝电脑网站支付付款后经 return_url（?order=<id>）回到本页，
  // 直接恢复该订单的轮询；读完后立刻抹掉查询参数避免刷新/分享时重复进入。
  useEffect(() => {
    const resumeId = new URLSearchParams(window.location.search).get("order");
    if (!resumeId || !/^[0-9a-f-]{36}$/i.test(resumeId)) return;
    window.history.replaceState(null, "", window.location.pathname);
    let cancelled = false;
    fetch(`${licenseApiRoot()}/api/license/orders/${resumeId}`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error("bad status"))))
      .then((view) => {
        if (!cancelled && view?.orderId) setOrder(view);
        else if (!cancelled) setError("未找到对应的订单，请重新发起支付。");
      })
      .catch(() => {
        if (!cancelled) setError("暂时无法查询订单状态，请稍后刷新重试。");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 通道就绪态：决定渲染微信/支付宝按钮与沙箱徽标。
  useEffect(() => {
    let cancelled = false;
    fetch(`${licenseApiRoot()}/api/license/healthz`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error("bad status"))))
      .then((payload) => {
        if (!cancelled) {
          setChannels(payload.channels ?? { wechat: false, alipay: false, mock: false });
          if (Number.isFinite(payload.amountFen) && payload.amountFen > 0) setPriceFen(payload.amountFen);
          // 折扣码后端未配置时隐藏输入，只按原价卖。
          setDiscountsReady(Boolean(payload.discounts));
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 二维码渲染（redirect 型订单跳收银台，不出二维码）。
  useEffect(() => {
    if (!order?.payload || order.type === "redirect") {
      setQrSrc("");
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(order.payload, { margin: 1, width: 464, color: { dark: "#1f1a17", light: "#ffffff" } })
      .then((url) => {
        if (!cancelled) setQrSrc(url);
      })
      .catch(() => {
        if (!cancelled) setQrSrc("");
      });
    return () => {
      cancelled = true;
    };
  }, [order?.payload]);

  // 2 秒轮询订单状态，直到 paid / expired。
  useEffect(() => {
    if (!order || order.state !== "created") return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const response = await fetch(`${licenseApiRoot()}/api/license/orders/${order.orderId}`);
        if (!response.ok) return;
        const view = await response.json();
        if (!cancelled && view.state !== "created") setOrder(view);
      } catch {
        // 网络抖动：等待下一拍。
      }
    }, 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [order]);

  // 服务端发信失败会自行重试（5s/20s）：付款页短暂补拍，让提示反映真实结果。
  useEffect(() => {
    if (!order || order.state !== "paid" || !order.customerEmailMasked || order.emailSent) return;
    if (emailWatchRef.current === order.orderId) return;
    emailWatchRef.current = order.orderId;
    let attempts = 0;
    const timer = window.setInterval(async () => {
      attempts += 1;
      try {
        const response = await fetch(`${licenseApiRoot()}/api/license/orders/${order.orderId}`);
        if (response.ok) {
          const view = await response.json();
          if (view.state === "paid") {
            setOrder(view);
            if (view.emailSent) window.clearInterval(timer);
          }
        }
      } catch {
        // 网络抖动：等待下一拍。
      }
      if (attempts >= 6) window.clearInterval(timer);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [order]);

  // 倒计时心跳（created 状态下每秒刷新剩余时间）。
  useEffect(() => {
    if (!order || order.state !== "created") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [order]);

  // 折扣码试算：服务端按当前售价复算应付金额；下单时服务端会再次校验。
  async function requestQuote(code: string) {
    const response = await fetch(`${licenseApiRoot()}/api/license/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ discountCode: code })
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.code || !Number.isFinite(payload?.amountFen)) {
      throw new Error(payload?.error ?? "折扣码校验失败，请稍后重试。");
    }
    return {
      code: String(payload.code),
      listAmountFen: Number(payload.listAmountFen ?? priceFen),
      amountFen: Number(payload.amountFen),
      discountFen: Number(payload.discountFen ?? 0)
    };
  }

  // 从桌面付费墙带 ?discount= 进入时自动套用，用户落地即看到折后应付金额。
  useEffect(() => {
    const fromApp = new URLSearchParams(window.location.search).get("discount");
    const code = String(fromApp ?? "").trim().toUpperCase();
    if (!code) return undefined;
    let cancelled = false;
    setDiscountInput(code);
    setDiscountBusy(true);
    setDiscountError("");
    requestQuote(code)
      .then((quote) => {
        if (cancelled) return;
        setDiscount(quote);
        setDiscountInput("");
      })
      .catch((caught: unknown) => {
        if (!cancelled) setDiscountError(caught instanceof Error ? caught.message : "折扣码校验失败，请稍后重试。");
      })
      .finally(() => {
        if (!cancelled) setDiscountBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // 仅在落地时执行一次；priceFen 变化不应重复套用同一折扣码。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function applyDiscount() {
    const code = discountInput.trim().toUpperCase();
    if (!code) {
      setDiscountError("请输入折扣码。");
      return;
    }
    setDiscountBusy(true);
    setDiscountError("");
    try {
      setDiscount(await requestQuote(code));
      setDiscountInput("");
    } catch (caught) {
      setDiscountError(caught instanceof Error ? caught.message : "折扣码校验失败，请稍后重试。");
    } finally {
      setDiscountBusy(false);
    }
  }

  async function createOrder(channel: BuyChannel) {
    setBusyChannel(channel);
    setError("");
    setCopied(false);
    try {
      const trimmedEmail = email.trim();
      try { window.localStorage.setItem("mf:buy-email", trimmedEmail); } catch { /* 隐私模式忽略 */ }
      const response = await fetch(`${licenseApiRoot()}/api/license/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel, email: trimmedEmail, discountCode: discount?.code ?? "" })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.orderId) {
        setError(payload?.error ?? "下单失败，请稍后重试。");
        return;
      }
      setOrder(payload);
      // 支付宝电脑网站支付：整页跳转支付宝收银台，付款后经 return_url 带订单号回来续轮询。
      if (payload.type === "redirect" && payload.payload) {
        window.location.assign(payload.payload);
      }
    } catch {
      setError("暂时无法连接支付服务，请检查网络后重试。");
    } finally {
      setBusyChannel(null);
    }
  }

  async function copyLicenseKey() {
    if (!order?.licenseKey) return;
    try {
      await navigator.clipboard.writeText(order.licenseKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      // 剪贴板被拒绝：用户可手动选中复制。
    }
  }

  const remainingMs = order?.state === "created" ? Math.max(0, Date.parse(order.expiresAt) - now) : 0;
  const remainingLabel = `${Math.floor(remainingMs / 60_000)}:${String(Math.floor((remainingMs % 60_000) / 1_000)).padStart(2, "0")}`;
  // 售价只信服务端：订单金额优先，折扣码试算结果次之，最后才是 healthz 下发的当前售价。
  const formatFen = (fen: number) => `¥${(fen / 100).toFixed(fen % 100 === 0 ? 0 : 2)}`;
  const amountLabel = formatFen(order?.amountFen ?? discount?.amountFen ?? priceFen);
  const channelLabel = order?.channel === "alipay" ? "支付宝" : order?.channel === "mock" ? "沙箱支付" : "微信支付";

  return (
    <main id="main-content" className="buy-page" tabIndex={-1}>
      <header className="buy-hero">
        <span className="section-kicker">购买 MinuteFlow</span>
        <h1>
          桌面版个人授权 {formatFen(discount?.amountFen ?? priceFen)}
          {discount && <s className="buy-list-price" aria-label={`原价 ${formatFen(priceFen)}`}>{formatFen(priceFen)}</s>}
        </h1>
        <p>扫码支付后立即获得激活码，可在最多 2 台你个人的设备上使用。支付由微信支付 / 支付宝安全处理，7 天内支持退款。</p>
        {channels?.mock && <span className="buy-sandbox">沙箱模式 · 商户通道联调中，支付不会产生真实扣款</span>}
      </header>
      <div className="buy-card">
        {loadError && (
          <div className="buy-fallback">
            <p>支付服务暂时不可用，请稍后刷新重试。</p>
            <a className="site-button site-button--ghost" href={siteHref("/buy/")} onClick={(event) => {
              event.preventDefault();
              setLoadError(false);
              window.location.reload();
            }}>重新加载</a>
          </div>
        )}
        {!loadError && !order && (
          <>
          <div className="buy-email">
            <label htmlFor="buy-email">邮箱（选填）</label>
            <input
              id="buy-email"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="用于接收激活码和找回，可不填"
              value={email}
              maxLength={254}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          {discountsReady && (discount ? (
            <div className="buy-discount buy-discount--applied" role="status">
              <span>
                折扣码 <b>{discount.code}</b> 已应用，已减 {formatFen(discount.discountFen)}，应付 {formatFen(discount.amountFen)}
              </span>
              <button type="button" className="buy-discount-remove" onClick={() => setDiscount(null)}>取消</button>
            </div>
          ) : (
            <div className="buy-discount">
              <label htmlFor="buy-discount">折扣码（选填）</label>
              <div className="buy-discount-row">
                <input
                  id="buy-discount"
                  value={discountInput}
                  placeholder="输入折扣码立减"
                  maxLength={32}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={discountError ? true : undefined}
                  onChange={(event) => setDiscountInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void applyDiscount();
                    }
                  }}
                />
                <button type="button" onClick={() => void applyDiscount()} disabled={discountBusy || busyChannel !== null}>
                  {discountBusy ? "校验中…" : "使用"}
                </button>
              </div>
              {discountError && <p className="buy-discount-error" role="alert">{discountError}</p>}
            </div>
          ))}
          <div className="buy-channels" role="group" aria-label="选择支付方式">
            <button
              type="button"
              className="buy-channel"
              disabled={!channels?.wechat || busyChannel !== null}
              onClick={() => void createOrder("wechat")}
            >
              <WechatLogo size={30} weight="fill" aria-hidden />
              <span>微信支付</span>
              <small>{channels?.wechat ? `${amountLabel} · 扫码支付` : "暂未开通"}</small>
            </button>
            <button
              type="button"
              className="buy-channel buy-channel--alipay"
              disabled={!channels?.alipay || busyChannel !== null}
              onClick={() => void createOrder("alipay")}
            >
              <QrCode size={30} weight="bold" aria-hidden />
              <span>支付宝</span>
              <small>{channels?.alipay ? `${amountLabel} · 跳转支付宝收银台` : "暂未开通"}</small>
            </button>
            {channels?.mock && (
              <button
                type="button"
                className="buy-channel buy-channel--mock"
                disabled={busyChannel !== null}
                onClick={() => void createOrder("mock")}
              >
                <Sparkle size={26} weight="fill" aria-hidden />
                <span>沙箱通道</span>
                <small>联调用 · 3 秒自动支付</small>
              </button>
            )}
          </div>
          </>
        )}
        {!loadError && order && order.state === "created" && order.type === "redirect" && (
          <div className="buy-qr">
            <strong>支付宝 · {amountLabel}</strong>
            <p className="buy-status">
              <span className="buy-dots" aria-hidden><i /><i /><i /></span>
              已跳转支付宝收银台，付款完成后本页会自动显示激活码
            </p>
            <button type="button" className="buy-regenerate" onClick={() => window.location.assign(order.payload)}>
              没有跳转？重新打开支付宝收银台
            </button>
          </div>
        )}
        {!loadError && order && order.state === "created" && order.type !== "redirect" && (
          <div className="buy-qr">
            <strong>{channelLabel} · {amountLabel}</strong>
            {qrSrc ? <img src={qrSrc} alt={`${channelLabel}付款二维码`} width={232} height={232} /> : <span className="buy-qr--pending" aria-hidden />}
            <p className="buy-status">
              <span className="buy-dots" aria-hidden><i /><i /><i /></span>
              等待支付 · 二维码 <b className="buy-countdown">{remainingLabel}</b> 内有效
            </p>
            <button type="button" className="buy-regenerate" onClick={() => void createOrder(order.channel)}>
              二维码过期？重新生成
            </button>
          </div>
        )}
        {!loadError && order && order.state === "expired" && (
          <div className="buy-qr">
            <strong>{order.type === "redirect" ? "订单已过期" : "二维码已过期"}</strong>
            <p className="buy-status">订单超时未支付，点击下方重新发起支付。</p>
            <button type="button" className="site-button site-button--primary" onClick={() => void createOrder(order.channel)}>
              重新发起支付
            </button>
          </div>
        )}
        {!loadError && order && order.state === "refunded" && (
          <div className="buy-qr">
            <strong>订单已退款</strong>
            <p className="buy-status">该订单的授权已撤销。如有疑问请联系 xhdp123@126.com。</p>
          </div>
        )}
        {!loadError && order && order.state === "paid" && (
          <div className="buy-license">
            <CheckCircle size={34} weight="fill" aria-hidden />
            <strong>支付成功</strong>
            <code className="buy-license__key">{order.licenseKey || "激活码生成中…请稍后刷新"}</code>
            {order.customerEmailMasked && (
              <p className="buy-license__sent">
                {order.emailSent
                  ? <>激活码已发送至 {order.customerEmailMasked}，请查收（别忘检查垃圾箱）。</>
                  : <>激活码暂未发出。请先复制本页激活码；也可以稍后到 <a href={siteHref("/recover/")}>找回激活码</a> 页用购买邮箱重发。</>}
              </p>
            )}
            <button type="button" className="site-button site-button--primary" onClick={() => void copyLicenseKey()}>
              {copied ? <><Check size={16} weight="bold" /> 已复制</> : <><Copy size={16} weight="bold" /> 复制激活码</>}
            </button>
            <ol className="buy-steps">
              <li>打开 MinuteFlow 桌面应用，进入「设置 → 激活」。</li>
              <li>粘贴激活码并确认，授权立即生效。</li>
              <li>激活码请在本地妥善保存，也可随时回到本页查询订单。</li>
            </ol>
          </div>
        )}
        {error && <p className="buy-error" role="alert">{error}</p>}
        <p className="buy-legal">
          付款由绍兴市臻书科技有限公司（zensoft.top）直接收款 ·{" "}
          <a href={siteHref("/refund/")}>7 天退款</a> ·{" "}
          <a href={siteHref("/recover/")}>找回激活码</a> ·{" "}
          <a href={siteHref("/terms/")}>服务条款</a>
        </p>
      </div>
    </main>
  );
}
