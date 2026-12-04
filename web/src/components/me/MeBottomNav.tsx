import {
  ArrowLeftRightIcon,
  ChartColumnIcon,
  CircleIcon,
  LayoutDashboardIcon,
  Link2Icon,
  PackageIcon,
  ShoppingBagIcon,
  type LucideIcon,
} from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { useI18n } from "@/i18n";
import { activeSection, meSections } from "@/lib/meSections";
import { cn } from "@/lib/utils";

/**
 * 入口 → 图标：纯展示映射，与侧栏（`nav.overview` / `nav.subscriptions`）
 * 共用同一套图形语言；图标是装饰，可读名称来自下面的文字标签。
 *
 * 键用 `string` 而不是 `MeSectionId`：入口本身完全由 `meSections()` 决定，
 * 增删 section 时这里不必先改类型就不会漏渲染；没登记的入口回落到中性图标，
 * 五个 / 四个都只是 `meSections()` 的当前快照。
 */
const SECTION_ICONS: Partial<Record<string, LucideIcon>> = {
  overview: LayoutDashboardIcon,
  subscription: Link2Icon,
  usage: ChartColumnIcon,
  forwards: ArrowLeftRightIcon,
  packages: PackageIcon,
  store: ShoppingBagIcon,
};

/** 未登记图标的入口用它兜底：中性、不与任何状态色冲突。 */
const FALLBACK_ICON: LucideIcon = CircleIcon;

/**
 * 390 门户的固定底部导航：`<md` 出现，入口按 `meSections()` 均分。
 *
 * 与顶部标签的关系：`<md` 时顶部标签整条隐藏（`MeShell` 里的
 * `max-md:hidden`），所以同一屏只有这一条导航带高亮，不会双高亮；
 * `md:` 起底部导航 `md:hidden` 消失，顶部标签接管——两边共用 768 这一个
 * 断点。选中态只用 primary + 一层淡淡的 primary 底（`bg-primary/10`），
 * 不引入新色相。
 *
 * 层级刻意低于 Dialog（z-50）：弹窗打开时遮罩盖住整条导航，
 * 既不挡住弹窗，也不会从遮罩里“漏”出来抢焦点。
 */
export function MeBottomNav() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const active = activeSection(pathname);
  // 入口、顺序、路径、文案全部来自 meSections()：删掉「用量」这类需求变更
  // 只改那一处，导航自动变成四项，这里不写死数量。
  const sections = meSections();

  return (
    <nav
      data-slot="me-bottom-nav"
      aria-label={t("me.bottomNav.ariaLabel")}
      className={cn(
        "fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background/95 backdrop-blur md:hidden",
        // iOS 安全区：整条导航抬到 Home Indicator 之上。
        // 内容区留白与 scroll-padding 用同一份高度（见 lib/meBottomNav.ts）。
        "pb-[env(safe-area-inset-bottom)]",
      )}
    >
      <div
        className="grid h-14"
        // 列数跟 section 数量走；等分靠 1fr，不写死列数。
        style={{
          gridTemplateColumns: `repeat(${sections.length}, minmax(0, 1fr))`,
        }}
      >
        {sections.map((section) => {
          const Icon = SECTION_ICONS[section.id] ?? FALLBACK_ICON;
          const isActive = active?.id === section.id;
          return (
            <Link
              key={section.id}
              to={section.path}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                // 每项宽 = 视口 / 入口数（390 下约 78 或 97.5）、高 56，不换行。
                "flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 px-1",
                "text-[11px] leading-none transition-colors duration-150",
                // 焦点环画在内部：贴底的控件不能让 outline 掉出视口。
                // 全局 `a:focus-visible` 是无层的 2px/offset 2，utility 层压不过
                // 无层规则，所以这里用 `!` 把偏移压回内侧。
                "focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-ring",
                isActive
                  ? "font-medium text-primary"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "flex h-7 w-12 shrink-0 items-center justify-center rounded-full transition-colors duration-150",
                  isActive && "bg-primary/10",
                )}
              >
                <Icon className="icon-lg" aria-hidden="true" />
              </span>
              <span className="max-w-full truncate">
                {t(section.labelKey)}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
