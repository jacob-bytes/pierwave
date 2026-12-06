import { TerminalIcon } from "lucide-react";
import { osBrand, type OsBrand } from "@/lib/osBrand";
import { cn } from "@/lib/utils";

/**
 * 14px 的发行版角标：只在卡片副行的发行版文本前出现。
 *
 * - 装饰性图形，`aria-hidden`（同一行已经有发行版文本，读屏不需要再念一遍）；
 * - 固定 `size-3.5`（14px）+ `shrink-0`，文本用 `truncate` 优先让位，
 *   390 下不会把整行顶到卡片外；
 * - 品牌色写在 SVG `fill` / `stroke` 里，不引入全局 token；
 * - 认不出的发行版画中性 `TerminalIcon`，不编造 logo。
 */
export function OsLogo({
  osName,
  osVersion,
  className,
}: {
  osName: string | null | undefined;
  osVersion: string | null | undefined;
  className?: string;
}) {
  const brand = osBrand({ os_name: osName, os_version: osVersion });

  return (
    <span
      data-slot="server-os-logo"
      data-os-brand={brand.kind}
      aria-hidden="true"
      className={cn(
        "inline-flex size-3.5 shrink-0 translate-y-0.5 items-center justify-center self-baseline",
        className,
      )}
    >
      {brand.kind === "unknown" ? (
        <TerminalIcon
          aria-hidden="true"
          className="size-3.5 text-muted-foreground"
        />
      ) : (
        <svg
          aria-hidden="true"
          focusable="false"
          viewBox="0 0 14 14"
          width="14"
          height="14"
          className="size-3.5"
        >
          <BrandGlyph brand={brand} />
        </svg>
      )}
    </span>
  );
}

/** 品牌图形；每个分支只画该品牌需要的最小形状。 */
function BrandGlyph({ brand }: { brand: OsBrand }) {
  const color = brand.color ?? "currentColor";

  switch (brand.kind) {
    case "ubuntu":
      // 橙色圆 + 三个白点（简化 Ubuntu 标志）。
      return (
        <>
          <circle cx="7" cy="7" r="6.4" fill={color} />
          <circle cx="7" cy="2.7" r="1.15" fill="#fff" />
          <circle cx="3.3" cy="9.35" r="1.15" fill="#fff" />
          <circle cx="10.7" cy="9.35" r="1.15" fill="#fff" />
        </>
      );

    case "debian":
      // 红色圆 + 白色螺旋（简化 swirl）。
      return (
        <>
          <circle cx="7" cy="7" r="6.4" fill={color} />
          <path
            d="M10.4 4.1c-1.9-1-4.4-.2-5.4 1.7-1 1.9-.2 4.3 1.8 5.3 1.5.8 3.3.5 4.4-.7"
            fill="none"
            stroke="#fff"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <path
            d="M9.2 6.1c-.8-.3-1.7.1-2 .9-.3.8.1 1.6.9 1.9.5.2 1.1.1 1.5-.2"
            fill="none"
            stroke="#fff"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </>
      );

    case "alpine":
      // 蓝色三角。
      return <path d="M7 2.4 12.2 11.4H1.8Z" fill={color} />;

    case "arch":
      // 蓝色 A。
      return (
        <>
          <path
            d="M3 11.5 7 2.5l4 9"
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M4.8 8h4.4"
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </>
      );

    case "centos":
    case "rocky":
    case "alma":
    case "fedora":
      // 各自品牌色圆形 + 首字母。
      return (
        <>
          <circle cx="7" cy="7" r="6.4" fill={color} />
          <text
            x="7"
            y="10.3"
            textAnchor="middle"
            fill="#fff"
            fontSize="8.5"
            fontWeight="700"
            fontFamily="ui-sans-serif, system-ui, sans-serif"
          >
            {brand.initial}
          </text>
        </>
      );

    case "windows":
      // 四格方块（同一 Windows 蓝，避免在 14px 里出现四种色相）。
      return (
        <>
          <rect x="1.7" y="1.7" width="4.8" height="4.8" rx="0.4" fill={color} />
          <rect x="7.5" y="1.7" width="4.8" height="4.8" rx="0.4" fill={color} />
          <rect x="1.7" y="7.5" width="4.8" height="4.8" rx="0.4" fill={color} />
          <rect x="7.5" y="7.5" width="4.8" height="4.8" rx="0.4" fill={color} />
        </>
      );

    case "macos":
      // 灰色圆形底 + 白色苹果剪影。
      return (
        <>
          <circle cx="7" cy="7" r="6.4" fill={color} />
          <path
            d="M9.6 7.3c0-1.2.9-1.8 1-1.9-.5-.8-1.4-.9-1.7-.9-.7-.1-1.4.4-1.8.4-.4 0-1-.4-1.6-.4-.8 0-1.6.5-2 1.2-.9 1.5-.2 3.8.6 5 .4.6.9 1.2 1.5 1.2.6 0 .8-.4 1.6-.4.8 0 1 .4 1.6.4.7 0 1.1-.6 1.5-1.2.5-.7.7-1.4.7-1.4-.1 0-1.4-.5-1.4-2Z"
            fill="#fff"
          />
          <path
            d="M8.2 4.1c.3-.4.6-1 .5-1.6-.5 0-1.1.3-1.5.8-.3.4-.6 1-.5 1.5.6.1 1.2-.3 1.5-.7Z"
            fill="#fff"
          />
        </>
      );

    case "unknown":
      return null;
  }
}
