/** 购买与找回激活码共用的授权服务接口定义。 */

// ---------------------------------------------------------------------------
// 购买页：选择通道 → 生成二维码 → 轮询订单 → 支付成功展示激活码
// ---------------------------------------------------------------------------
export type BuyChannel = "wechat" | "alipay" | "mock";

export type BuyOrder = {
  orderId: string;
  channel: BuyChannel;
  state: string;
  type?: string;
  payload: string;
  amountFen: number;
  discountCode?: string;
  listAmountFen?: number;
  discountFen?: number;
  expiresAt: string;
  licenseKey?: string;
  customerEmailMasked?: string;
  // 支付落账后异步发信：只有服务端确认发出才是 true。
  emailSent?: boolean;
};

/** 授权后端地址：生产与官网同域（nginx /api/license），本地联调直连 8787。 */
export function licenseApiRoot(): string {
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1"
    ? "http://127.0.0.1:8787"
    : "";
}
