import type { ReactNode } from "react";
import {
  LayoutGridIcon,
  ListIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useI18n } from "@/i18n";
import {
  UNGROUPED_GROUP_KEY,
  type StatusFilter,
  type StatusGroupFilter,
  type StatusGroupTab,
  type StatusView,
} from "@/lib/publicStatus";
import { cn } from "@/lib/utils";

type Segment<T extends string> = {
  value: T;
  label: string;
  title?: string;
  icon?: ReactNode;
  count?: number;
};

/**
 * 与参考项目同款的 segmented 控件：一个带边框的容器里放互斥的选项。
 * 状态标签与视图切换共用，尺寸与工具栏里的搜索框统一为 32px 高。
 */
function Segmented<T extends string>({
  items,
  value,
  onChange,
  label,
  className,
}: {
  items: Segment<T>[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "inline-flex h-8 max-sm:h-12 shrink-0 items-center gap-0.5 rounded-md border border-border bg-card p-0.5",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            onClick={() => onChange(item.value)}
            aria-pressed={active}
            aria-label={item.label === "" ? item.title : undefined}
            title={item.title}
            className={cn(
              "relative inline-flex h-7 max-sm:h-11 max-sm:min-w-11 items-center gap-1.5 rounded text-xs whitespace-nowrap transition-colors",
              "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
              // 纯图标按钮：min-w-8 保证 32px 宽，after 把 28px 高补到 32px，
              // 不改变分段控件的外观与行高。
              item.label === ""
                ? "min-w-8 max-sm:min-w-11 px-1.5 after:absolute after:-inset-y-0.5 after:inset-x-0 after:content-['']"
                : "px-2",
              active
                ? "bg-accent font-medium text-primary"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {item.icon}
            {item.label}
            {item.count !== undefined ? (
              <span
                className={cn(
                  "tnum min-w-[18px] rounded-full px-1 text-center type-micro font-medium",
                  active
                    ? "bg-primary/15 text-foreground"
                    : "bg-muted text-foreground",
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 分组标签：纯文字，不画边框；激活态只换成主色。
 * 与参考项目一致 —— 分组是列表的「位置」，不是需要围起来的控件。
 *
 * 按钮上不再画数量：数量由工具栏右侧「清除筛选 x / y 台」承担。
 * 屏幕阅读器仍需要知道每组有几台，所以数量放进 `aria-label`
 * （如「新加坡，1 台」），视觉上不占位、可访问性不丢。
 *
 * 公开探针页刻意把主机称为「节点」而不是管理端的「服务器」：
 * 访客只关心服务是否可用，「节点」更接近他们看到的对象；管理端
 * `/servers` 仍叫「服务器」。同一页面内不得混用两种叫法。
 */
function GroupTab({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
}) {
  const { t } = useI18n();

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={t(
        count === 1
          ? "publicStatus.groups.countAriaOne"
          : "publicStatus.groups.countAria",
        { name: label, count },
      )}
      className={cn(
        "inline-flex items-center rounded text-xs font-medium whitespace-nowrap transition-colors",
        // 手机上这一行是页面第一个控件，给 32px 的点击高度与左右 padding；
        // 桌面端保持纯文字行，靠容器的 14px 间距分隔。
        "max-sm:h-11 max-sm:min-w-11 max-sm:px-2",
        "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
        active
          ? "text-primary"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}

/**
 * 汇总与列表之间的一行：分组标签、状态标签、清除筛选、命中数量、搜索、视图切换。
 * 与参考项目的 `Toolbar` 同一个信息层次 —— 这一行只放「作用于下方列表」
 * 的控件，不再重复汇总里已有的总数。
 */
export function Toolbar({
  counts,
  total,
  filter,
  onFilter,
  groups,
  group,
  onGroup,
  query,
  onQuery,
  view,
  onView,
  narrowing,
  shown,
  onClear,
}: {
  /** 已经按搜索与分组筛过的计数；标签上的数字与点下去看到的结果一致。 */
  counts: Record<StatusFilter, number>;
  /**
   * 节点总数，只用于「已显示 / 总数」与「全部节点」的 `aria-label`。
   *
   * 分组按钮不再画数量，右侧「清除筛选 x / y 台」是数量的唯一可见来源：
   * 只选中分组时 `x` 就是该分组的节点数，`y` 是全部节点数；如果再叠加
   * 状态或搜索，`x` 是三者叠加后实际显示的条数（和下方列表一致）。
   */
  total: number;
  filter: StatusFilter;
  onFilter: (filter: StatusFilter) => void;
  /** 由节点列表派生；为空表示没有任何具名分组，整行不渲染。 */
  groups: StatusGroupTab[];
  group: StatusGroupFilter;
  onGroup: (group: StatusGroupFilter) => void;
  query: string;
  onQuery: (query: string) => void;
  view: StatusView;
  onView: (view: StatusView) => void;
  /** 搜索、状态或分组是否正在收窄列表：只在有隐藏时显示清除与计数。 */
  narrowing: boolean;
  /** 三个条件叠加后的实际条数，不能从 `counts[filter]` 反推。 */
  shown: number;
  onClear: () => void;
}) {
  const { t } = useI18n();

  const filters: Segment<StatusFilter>[] = [
    { value: "all", label: t("publicStatus.filter.all"), count: counts.all },
    {
      value: "online",
      label: t("publicStatus.filter.online"),
      count: counts.online,
    },
    {
      value: "offline",
      label: t("publicStatus.filter.offline"),
      count: counts.offline,
    },
    {
      value: "abnormal",
      label: t("publicStatus.filter.abnormal"),
      count: counts.abnormal,
    },
  ];

  const views: Segment<StatusView>[] = [
    {
      value: "grid",
      label: "",
      title: t("publicStatus.toolbar.gridView"),
      icon: <LayoutGridIcon className="icon-sm" aria-hidden="true" />,
    },
    {
      value: "list",
      label: "",
      title: t("publicStatus.toolbar.listView"),
      icon: <ListIcon className="icon-sm" aria-hidden="true" />,
    },
  ];

  return (
    <div
      data-slot="status-toolbar"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1"
    >
      {groups.length > 0 ? (
        <>
          <div
            role="group"
            aria-label={t("publicStatus.groups.title")}
            className="flex min-h-8 shrink-0 flex-wrap items-center gap-3.5 max-sm:w-full max-sm:gap-0"
          >
            <GroupTab
              active={group === null}
              onClick={() => onGroup(null)}
              label={t("publicStatus.groups.all")}
              count={total}
            />
            {groups.map((tab) => {
              const filterKey = tab.name ?? UNGROUPED_GROUP_KEY;
              return (
                <GroupTab
                  key={`group:${tab.name ?? ""}`}
                  active={group === filterKey}
                  onClick={() => onGroup(filterKey)}
                  label={tab.name ?? t("publicStatus.groups.ungrouped")}
                  count={tab.count}
                />
              );
            })}
          </div>
          <span
            className="h-5 w-px shrink-0 bg-border max-sm:hidden"
            aria-hidden="true"
          />
        </>
      ) : null}

      <Segmented
        items={filters}
        value={filter}
        onChange={onFilter}
        label={t("publicStatus.toolbar.filter")}
        // 320px 英文四个筛选标签总宽约 312px，放不下一行：允许该组自身换行，
        // 页面不产生横向滚动。高度只在 <359px 放开（max-sm:h-12 在生成 CSS
        // 里更靠后，所以这里要 !）；359px 起仍是原来的一行 48px，不回归。
        className="max-sm:max-w-full max-sm:flex-wrap max-[359px]:h-auto!"
      />

      {narrowing ? (
        <>
          <button
            type="button"
            onClick={onClear}
            className="inline-flex h-8 max-sm:min-h-11 items-center rounded px-1 text-xs text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            {t("publicStatus.toolbar.clearFilters")}
          </button>
          <span className="tnum inline-flex h-8 shrink-0 items-center px-1 text-xs whitespace-nowrap text-muted-foreground">
            {t("publicStatus.toolbar.shown", {
              shown,
              total,
            })}
          </span>
        </>
      ) : null}

      <div className="ml-auto flex items-center gap-2">
        <label className="relative inline-flex h-8 max-sm:h-11 items-center">
          <SearchIcon
            className="pointer-events-none absolute left-2 icon-sm text-muted-foreground"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder={t("publicStatus.toolbar.searchPlaceholder")}
            aria-label={t("publicStatus.toolbar.searchAria")}
            className="h-8 max-sm:h-11 w-40 rounded-md border border-input bg-card pr-8 pl-7 text-xs outline-none transition placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 sm:w-52 dark:bg-card [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query !== "" ? (
            <button
              type="button"
              onClick={() => onQuery("")}
              aria-label={t("publicStatus.toolbar.clearSearch")}
              className="absolute right-0 grid size-8 max-sm:size-11 place-items-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
            >
              <XIcon className="icon-sm" aria-hidden="true" />
            </button>
          ) : null}
        </label>

        <Segmented
          items={views}
          value={view}
          onChange={onView}
          label={t("publicStatus.toolbar.view")}
        />
      </div>
    </div>
  );
}
