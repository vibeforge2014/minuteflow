/** canvas 不认 light-dark() 与 CSS 变量：借一个探针元素让浏览器算出当前外观下的实际颜色。 */
export function readColors(host: HTMLElement, variables: string[]) {
  const probe = document.createElement("i");
  probe.hidden = true;
  host.parentElement?.append(probe);
  const colors = variables.map((name) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  });
  probe.remove();
  return colors;
}

/** 深浅色切换时通知，画布据此重取颜色。返回取消监听的函数。 */
export function onAppearanceChange(listener: () => void) {
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", listener);
  const appearance = new MutationObserver(listener);
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
  return () => {
    scheme.removeEventListener("change", listener);
    appearance.disconnect();
  };
}
