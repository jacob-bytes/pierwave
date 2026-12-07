/**
 * 可用率色阶的视觉 token。
 *
 * 单独成文件是为了让点阵、详情条、图例与浮层共用同一份映射，同时避免
 * `Availability.tsx ↔ AvailabilityTooltip.tsx` 互相 import 形成环。
 */

import type { AvailabilityTone } from "@/lib/publicStatus";

/** 四种色阶共用一份 token 映射，图例、卡片和表格不会各写一套。 */
export const AVAILABILITY_BAR_CLASS: Record<AvailabilityTone, string> = {
  ok: "bg-primary",
  warn: "bg-warning",
  down: "bg-destructive",
  // 两端都只调 alpha，不引入新色相。
  // 亮色 20% 对白卡只有 1.31:1；75% 白卡实测 3.37:1，
  // 异常卡的 muted/40 底约 3.19:1，仍刚过 3:1，也是图例里最低一档的灰。
  // 深色 20% 在卡片底上 1.37:1；60% 合成后 3.16–3.27:1。
  unknown: "bg-muted-foreground/75 dark:bg-muted-foreground/60",
};

export const AVAILABILITY_TEXT_CLASS: Record<AvailabilityTone, string> = {
  ok: "text-foreground",
  warn: "text-warning",
  down: "text-destructive",
  unknown: "text-muted-foreground",
};
