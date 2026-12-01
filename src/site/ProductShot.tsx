/**
 * 产品截图：按访问者的系统外观切换浅色 / 深色实机截图（与桌面端深色模式一致）。
 * 两套截图都由 scripts/dev/capture-product-shots.mjs 从同一份演示数据生成。
 */
type Props = {
  light: string;
  dark: string;
  alt: string;
  priority?: boolean;
};

export function ProductShot({ light, dark, alt, priority = false }: Props) {
  return (
    <picture>
      <source media="(prefers-color-scheme: dark)" srcSet={dark} />
      <img
        src={light}
        alt={alt}
        width={1440}
        height={900}
        {...(priority ? { fetchPriority: "high" as const } : { loading: "lazy" as const })}
      />
    </picture>
  );
}
