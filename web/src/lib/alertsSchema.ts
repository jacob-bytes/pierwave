import { z } from "zod";
import type { TFunction } from "@/i18n";
import {
  ALERT_EVENTS,
  ALERT_COOLDOWN_MAX,
  ALERT_COOLDOWN_MIN,
  hasWhitespaceOrControl,
  isHttpUrl,
  parseTelegramAdminChatIds,
} from "@/lib/alerts";
import { requiredIntField } from "@/lib/schemas";
import {
  USER_BOT_TOKEN_MAX,
  isValidUserBotUsername,
} from "@/lib/userBot";

/**
 * P13：告警通知卡片的表单校验。
 *
 * 单独成文件，避免 `lib/schemas.ts`（被入口里的修改密码对话框间接引用）
 * 把整个 `lib/alerts.ts` 拉进入口 chunk；设置页是懒加载的。
 */
export function alertsSettingsSchema(t: TFunction) {
  return z.object({
    // 与后端一致：最多 256 字符，且不允许空白 / 控制字符（首尾空白先 trim）。
    telegram_bot_token: z
      .string()
      .trim()
      .max(256, t("settings.alerts.validation.token"))
      .refine(
        (value) => !hasWhitespaceOrControl(value),
        t("settings.alerts.validation.token"),
      ),
    telegram_chat_id: z
      .string()
      .trim()
      .max(128, t("settings.alerts.validation.chatId"))
      .refine(
        (value) => !hasWhitespaceOrControl(value),
        t("settings.alerts.validation.chatId"),
      ),
    webhook_url: z
      .string()
      .trim()
      .max(2048, t("settings.alerts.validation.webhookUrl"))
      .refine(
        (value) => value === "" || isHttpUrl(value),
        t("settings.alerts.validation.webhookUrl"),
      ),
    alert_events: z.array(z.enum(ALERT_EVENTS)),
    alert_cooldown_secs: requiredIntField(
      ALERT_COOLDOWN_MIN,
      ALERT_COOLDOWN_MAX,
      t("settings.alerts.validation.cooldown"),
    ),
    /*
     * P14.5：用户通知 Bot。Token 留空 = 保持已保存值（后端不回显明文）；
     * 用户名空串合法（= 后端 getMe 自动获取），非空按 Telegram 规则校验。
     */
    user_bot_token: z
      .string()
      .trim()
      .max(USER_BOT_TOKEN_MAX, t("settings.userBot.validation.token"))
      .refine(
        (value) => !hasWhitespaceOrControl(value),
        t("settings.userBot.validation.token"),
      ),
    user_bot_username: z
      .string()
      .trim()
      .refine(
        (value) => isValidUserBotUsername(value),
        t("settings.userBot.validation.username"),
      ),
    user_bot_enabled: z.boolean(),
    /*
     * 管理员 Telegram 命令 Bot：与告警 Bot 复用同一个 `telegram_bot_token`。
     * Chat ID 列表的解析 / 去重 / 上限与后端 `parse_telegram_admin_chat_ids`
     * 完全一致（逗号或换行分隔），保存时规范化成逗号串。
     */
    telegram_admin_chat_ids: z
      .string()
      .superRefine((value, ctx) => {
        const parsed = parseTelegramAdminChatIds(value);
        if (parsed.ok) return;
        const key =
          parsed.error === "tooLong"
            ? "settings.alerts.adminBot.validation.tooLong"
            : parsed.error === "idTooLong"
              ? "settings.alerts.adminBot.validation.idTooLong"
              : parsed.error === "tooMany"
                ? "settings.alerts.adminBot.validation.tooMany"
                : "settings.alerts.adminBot.validation.invalid";
        ctx.addIssue({ code: "custom", message: t(key) });
      }),
    telegram_bot_enabled: z.boolean(),
  });
}

export type AlertsFormValues = z.infer<
  ReturnType<typeof alertsSettingsSchema>
>;
