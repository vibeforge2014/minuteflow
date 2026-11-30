/**
 * 付费功能守卫：已授权直接放行；未授权记住触发原因并弹出付费墙（¥99 一次性购买）。
 * resume 是「买完就该继续做的那一步」：激活成功后由关闭回调接续，不必让用户重走入口。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import type { LicenseStatus } from "../../types";

export function useLicenseGate() {
  const [licenseStatus, setLicenseStatus] = useState<LicenseStatus | null>(null);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [paywallReason, setPaywallReason] = useState<string>();
  const pendingPremiumActionRef = useRef<(() => void) | null>(null);
  const licenseStatusRef = useRef<LicenseStatus | null>(licenseStatus);
  useEffect(() => {
    licenseStatusRef.current = licenseStatus;
  }, [licenseStatus]);

  useEffect(() => {
    api.licensing.getStatus().then(setLicenseStatus).catch(() => setLicenseStatus(null));
  }, []);

  const openPaywall = useCallback((reason: string) => {
    setPaywallReason(reason);
    setPaywallOpen(true);
  }, []);

  const requirePremium = (reason: string, resume?: () => void) => {
    if (licenseStatus?.state === "licensed") return true;
    pendingPremiumActionRef.current = resume ?? null;
    openPaywall(reason);
    return false;
  };

  /** 付费墙关闭：已授权则继续被打断的动作；未购买则丢弃，避免下次误触发。 */
  const handlePaywallClose = useCallback(() => {
    const resume = pendingPremiumActionRef.current;
    pendingPremiumActionRef.current = null;
    setPaywallOpen(false);
    if (resume && licenseStatusRef.current?.state === "licensed") {
      // 等退场动画走完再执行，避免录音条/抽屉与对话框重叠出现。
      window.setTimeout(resume, 220);
    }
  }, []);

  return {
    licenseStatus,
    setLicenseStatus,
    licensed: licenseStatus?.state === "licensed",
    paywallOpen,
    paywallReason,
    openPaywall,
    requirePremium,
    handlePaywallClose
  };
}
