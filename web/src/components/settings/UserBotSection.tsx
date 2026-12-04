import { useState } from "react";
import type { UseFormReturn } from "react-hook-form";
import {
  CircleCheckIcon,
  EyeIcon,
  EyeOffIcon,
  SendIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { FormField } from "@/components/FormField";
import {
  SettingsGroup,
  SETTINGS_FULL_ROW,
} from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { AlertsFormValues } from "@/lib/alertsSchema";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

interface UserBotSectionProps {
  form: UseFormReturn<AlertsFormValues>;
  /** 后端只给 `user_bot_has_token`，不回显 Token 明文。 */
  savedHasToken: boolean;
  /** 旧后端不返回 `user_bot_*` 时整块降级，且保存时不提交这些键。 */
  supported: boolean;
  saving: boolean;
}

/**
 * P14.5：管理端的用户通知 Bot 区块。
 *
 * 与上面两个分组（管理员告警 Bot / Webhook）刻意分开：这是另一个 Bot，
 * Token、用户名、开关都独立；未启用时用户端只会看到「通知未开放」。
 * 字段随告警表单同一条保存栏提交，不另起一套保存逻辑。
 */
export function UserBotSection({
  form,
  savedHasToken,
  supported,
  saving,
}: UserBotSectionProps) {
  const { t } = useI18n();
  /** 默认掩码；管理员主动点击眼睛图标才显示自己刚输入的明文。 */
  const [showToken, setShowToken] = useState(false);
  const tokenInput = form.watch("user_bot_token") ?? "";
  const enabled = form.watch("user_bot_enabled") === true;
  const hasToken = savedHasToken || tokenInput.trim() !== "";
  const disabled = saving || !supported;
  const showTokenRequired = supported && enabled && !hasToken;

  return (
    <div data-slot="settings-user-bot">
      <SettingsGroup
        icon={SendIcon}
        title={t("settings.userBot.title")}
        description={t("settings.userBot.desc")}
      >
        {supported ? null : (
          <p
            className={cn(
              SETTINGS_FULL_ROW,
              "flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning",
            )}
          >
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            {t("settings.userBot.unsupported")}
          </p>
        )}

        <FormField
          label={t("settings.userBot.token")}
          htmlFor="settings-user-bot-token"
          hint={
            savedHasToken ? (
              <span className="flex items-start gap-1.5">
                <CircleCheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                <span>{t("settings.userBot.tokenConfigured")}</span>
              </span>
            ) : (
              t("settings.userBot.tokenNotConfigured")
            )
          }
          error={form.formState.errors.user_bot_token?.message}
        >
          <div className="relative">
            <Input
              id="settings-user-bot-token"
              type={showToken ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                savedHasToken && tokenInput.trim() === ""
                  ? t("settings.userBot.savedPlaceholder")
                  : t("settings.userBot.tokenPlaceholder")
              }
              className="pr-10"
              disabled={disabled}
              aria-invalid={Boolean(form.formState.errors.user_bot_token)}
              {...form.register("user_bot_token")}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute top-1/2 right-1 -translate-y-1/2"
              aria-label={
                showToken
                  ? t("settings.userBot.hideToken")
                  : t("settings.userBot.showToken")
              }
              aria-pressed={showToken}
              title={
                showToken
                  ? t("settings.userBot.hideToken")
                  : t("settings.userBot.showToken")
              }
              disabled={disabled}
              onClick={() => setShowToken((current) => !current)}
            >
              {showToken ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
          </div>
        </FormField>

        <FormField
          label={t("settings.userBot.username")}
          htmlFor="settings-user-bot-username"
          hint={t("settings.userBot.usernameHint")}
          error={form.formState.errors.user_bot_username?.message}
        >
          <Input
            id="settings-user-bot-username"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("settings.userBot.usernamePlaceholder")}
            disabled={disabled}
            aria-invalid={Boolean(form.formState.errors.user_bot_username)}
            {...form.register("user_bot_username")}
          />
        </FormField>

        <div
          className={cn(
            SETTINGS_FULL_ROW,
            "flex items-center justify-between gap-4 rounded-lg border bg-muted/20 px-3 py-3",
          )}
        >
          <div className="min-w-0">
            <Label
              htmlFor="settings-user-bot-enabled"
              className="cursor-pointer text-sm font-medium"
            >
              {t("settings.userBot.enabled")}
            </Label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t("settings.userBot.enabledHint")}
            </p>
          </div>
          <Switch
            id="settings-user-bot-enabled"
            className="shrink-0"
            checked={enabled}
            disabled={disabled}
            onCheckedChange={(next) =>
              form.setValue("user_bot_enabled", next === true, {
                shouldDirty: true,
                shouldValidate: true,
              })
            }
          />
        </div>

        {showTokenRequired ? (
          <p
            data-slot="settings-user-bot-token-required"
            className={cn(
              SETTINGS_FULL_ROW,
              "flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning",
            )}
          >
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            {t("settings.userBot.tokenRequired")}
          </p>
        ) : null}
      </SettingsGroup>
    </div>
  );
}
