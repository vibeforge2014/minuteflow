/**
 * 产品截图：按访问者的系统外观切换浅色 / 深色实机截图（与桌面端深色模式一致）。
 * 展示两种外观下的应用界面，使用实际图片尺寸为加载预留空间。
 */
type Props = {
  light: string;
  dark: string;
  alt: string;
  priority?: boolean;
  className?: string;
  width?: number;
  height?: number;
};

export function ProductShot({ light, dark, alt, priority = false, className, width = 1440, height = 900 }: Props) {
  return (
    <picture className={className}>
      <source media="(prefers-color-scheme: dark)" srcSet={dark} />
      <img
        src={light}
        alt={alt}
        width={width}
        height={height}
        {...(priority ? { fetchPriority: "high" as const } : { loading: "lazy" as const })}
      />
    </picture>
  );
}
