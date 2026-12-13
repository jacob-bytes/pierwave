import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { paginationItems } from "@/lib/pagination";
import { cn } from "@/lib/utils";

/**
 * 列表页脚分页：区间 / 总数 + 上一页 + 页码 + 下一页。
 *
 * 服务器与用户列表共用；客户端切页，不发新请求。页码窗口由
 * `lib/pagination.ts` 的纯函数计算，越界页已在调用方夹好。
 *
 * 390 下摘要与页码分两行，按钮仍保留文字（不是纯图标），键盘与读屏都能
 * 直接拿到「上一页 / 第 3 页 / 下一页」。
 */
export function ListPagination({
  page,
  pages,
  summary,
  ariaLabel,
  onPageChange,
  className,
}: {
  page: number;
  pages: number;
  /** 「第 1–50 条，共 260 条」这类已翻译的摘要。 */
  summary: string;
  ariaLabel: string;
  onPageChange: (page: number) => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (pages <= 1) return null;

  const items = paginationItems(page, pages);

  return (
    <nav
      data-slot="list-pagination"
      data-page={page}
      data-pages={pages}
      aria-label={ariaLabel}
      className={cn(
        "flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <span
        data-slot="list-pagination-summary"
        className="tnum text-muted-foreground"
      >
        {summary}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        <Button
          data-slot="list-page-prev"
          variant="outline"
          size="sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label={t("common.pagination.prev")}
        >
          <ChevronLeftIcon aria-hidden="true" />
          {t("common.pagination.prev")}
        </Button>
        {items.map((item, index) =>
          item === "ellipsis" ? (
            <span
              key={`ellipsis-${index}`}
              aria-hidden="true"
              className="px-1 text-muted-foreground"
            >
              …
            </span>
          ) : (
            <Button
              key={item}
              data-slot="list-page-number"
              data-page-number={item}
              variant={item === page ? "default" : "outline"}
              size="sm"
              aria-label={
                item === page
                  ? t("common.pagination.currentPageAria", { page: item })
                  : t("common.pagination.pageAria", { page: item })
              }
              aria-current={item === page ? "page" : undefined}
              onClick={() => onPageChange(item)}
              className="tnum min-w-7 px-2"
            >
              {item}
            </Button>
          ),
        )}
        <Button
          data-slot="list-page-next"
          variant="outline"
          size="sm"
          disabled={page >= pages}
          onClick={() => onPageChange(page + 1)}
          aria-label={t("common.pagination.next")}
        >
          {t("common.pagination.next")}
          <ChevronRightIcon aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
}
