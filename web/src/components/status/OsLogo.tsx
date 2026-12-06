import type { CSSProperties } from "react";
import { TerminalIcon } from "lucide-react";
import { osBrand } from "@/lib/osBrand";
import { OS_ICONS, type OsIconKind } from "@/lib/osLogos";
import { cn } from "@/lib/utils";

/**
 * 14px 的发行版角标：只在卡片副行的发行版文本前出现。
 *
 * - 使用 simple-icons 的品牌路径（内联在 `osLogos.ts`，CC0），
 *   比手绘示意更接近用户熟悉的发行版标志；
 * - 装饰性图形，`aria-hidden`（同一行已经有发行版文本）；
 * - 暗色下把品牌色向白色混 60%，避免 AlmaLinux 黑 / CentOS 深蓝在卡片上消失；
 * - 固定 `size-3.5` + `shrink-0`，文本 `truncate` 优先让位；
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
      ) : brand.kind === "windows" ? (
        <WindowsGlyph />
      ) : (
        <BrandGlyph kind={brand.kind as OsIconKind} />
      )}
    </span>
  );
}

function BrandGlyph({ kind }: { kind: OsIconKind }) {
  const icon = OS_ICONS[kind];
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      className="size-3.5 fill-(--brand) dark:fill-[color-mix(in_oklab,var(--brand)_60%,white)]"
      style={{ "--brand": `#${icon.hex}` } as CSSProperties}
    >
      <path d={icon.path} />
    </svg>
  );
}

/** simple-icons 没有 Windows 图标；四格方块保持中性、不用四种色相。 */
function WindowsGlyph() {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 14 14" className="size-3.5">
      <rect x="1.7" y="1.7" width="4.8" height="4.8" rx="0.4" fill="#0078D4" />
      <rect x="7.5" y="1.7" width="4.8" height="4.8" rx="0.4" fill="#0078D4" />
      <rect x="1.7" y="7.5" width="4.8" height="4.8" rx="0.4" fill="#0078D4" />
      <rect x="7.5" y="7.5" width="4.8" height="4.8" rx="0.4" fill="#0078D4" />
    </svg>
  );
}
