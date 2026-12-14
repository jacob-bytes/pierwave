import { useState } from "react";
import { InfoIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import {
  announcementRevision,
  dismissAnnouncementRevision,
  normalizeAnnouncement,
  readDismissedAnnouncementRevision,
} from "@/lib/publicSite";
import { usePublicSite } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/**
 * 用户门户顶部的站点公告。
 *
 * 普通文档流里的横幅，不是 `fixed`：它不会遮住标签栏或底部导航。
 * 关闭状态按公告修订号（`announcement_updated_at` + 正文哈希）记在
 * localStorage；公告更新后修订号变化，横幅重新出现。
 *
 * 未配置公告、加载中、接口 404 时都不渲染，避免空横幅闪一下。
 */
export function AnnouncementBanner() {
  const { t } = useI18n();
  const site = usePublicSite();
  const [dismissed, setDismissed] = useState<string | null>(() =>
    readDismissedAnnouncementRevision(),
  );

  const announcement = normalizeAnnouncement(site.data?.announcement);
  if (!announcement) return null;

  const revision = announcementRevision(announcement);
  if (dismissed === revision) return null;

  const warning = announcement.level === "warning";
  const Icon = warning ? TriangleAlertIcon : InfoIcon;

  function handleDismiss() {
    dismissAnnouncementRevision(revision);
    setDismissed(revision);
  }

  return (
    <aside
      data-slot="me-announcement"
      data-level={announcement.level}
      role="status"
      aria-label={t("me.announcement.label")}
      className={cn(
        // 390 下先保住宽度：图标与关闭键固定，正文可换行、长串可断行。
        "flex w-full min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-sm sm:px-4",
        warning
          ? "border-warning/30 bg-warning/10 text-warning"
          : "border-primary/25 bg-primary/5 text-foreground",
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-0.5 size-4 shrink-0",
          warning ? "text-warning" : "text-primary",
        )}
      />
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed [overflow-wrap:anywhere]">
        {announcement.text}
      </p>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label={t("me.announcement.dismiss")}
        className={cn(
          "-m-1 grid size-8 shrink-0 place-items-center rounded-md p-1 transition-colors max-sm:-m-2 max-sm:size-11 max-sm:p-0",
          "hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <XIcon className="size-4" aria-hidden="true" />
      </button>
    </aside>
  );
}
