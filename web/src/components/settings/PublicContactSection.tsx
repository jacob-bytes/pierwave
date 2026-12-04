import type { UseFormReturn } from "react-hook-form";
import { InfoIcon, MegaphoneIcon } from "lucide-react";
import { FormField } from "@/components/FormField";
import { SettingsGroup } from "@/components/settings/SettingsGroup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import type { Settings } from "@/lib/api";
import type { SettingsGeneralValues } from "@/lib/schemas";
import { useI18n } from "@/i18n";

/**
 * 设置 → 常规 →「对外信息」。
 *
 * 四个联系方式字段与公告正文都属于「常规」表单，由底部同一条保存栏提交；
 * 这里不再有自己的保存按钮，避免同一页出现两条保存语义。
 *
 * 旧后端不返回这些键时，整块降级成「当前后端不支持」并禁用输入，
 * 保存时也不会把未知键塞进 PATCH 让后端整单拒绝。
 */
export function PublicContactSection({
  form,
  initial,
  saving,
}: {
  form: UseFormReturn<SettingsGeneralValues>;
  initial: Settings;
  saving: boolean;
}) {
  const { t } = useI18n();
  const contactSupported =
    initial.contact_telegram !== undefined ||
    initial.contact_email !== undefined ||
    initial.contact_url !== undefined ||
    initial.contact_note !== undefined;
  const announcementSupported =
    initial.announcement !== undefined ||
    initial.announcement_level !== undefined;
  const unsupported = !contactSupported || !announcementSupported;
  const level = form.watch("announcement_level");
  const levelError = form.formState.errors.announcement_level?.message;

  return (
    <SettingsGroup
      icon={MegaphoneIcon}
      title={t("settings.publicContact.title")}
      description={t("settings.publicContact.desc")}
      className="md:col-span-2"
    >
      {unsupported ? (
        <div className="lg:col-span-2">
          <Alert>
            <InfoIcon aria-hidden="true" />
            <AlertDescription>
              {t("settings.publicContact.unsupported")}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      <FormField
        label={t("settings.publicContact.telegram")}
        htmlFor="settings-contact-telegram"
        hint={t("settings.publicContact.telegramHint")}
        error={form.formState.errors.contact_telegram?.message}
      >
        <Input
          id="settings-contact-telegram"
          autoComplete="off"
          placeholder={t("settings.publicContact.telegramPlaceholder")}
          disabled={saving || !contactSupported}
          aria-invalid={Boolean(form.formState.errors.contact_telegram)}
          {...form.register("contact_telegram")}
        />
      </FormField>

      <FormField
        label={t("settings.publicContact.email")}
        htmlFor="settings-contact-email"
        hint={t("settings.publicContact.emailHint")}
        error={form.formState.errors.contact_email?.message}
      >
        <Input
          id="settings-contact-email"
          type="email"
          autoComplete="off"
          placeholder={t("settings.publicContact.emailPlaceholder")}
          disabled={saving || !contactSupported}
          aria-invalid={Boolean(form.formState.errors.contact_email)}
          {...form.register("contact_email")}
        />
      </FormField>

      <FormField
        label={t("settings.publicContact.url")}
        htmlFor="settings-contact-url"
        hint={t("settings.publicContact.urlHint")}
        error={form.formState.errors.contact_url?.message}
      >
        <Input
          id="settings-contact-url"
          type="url"
          autoComplete="off"
          placeholder={t("settings.publicContact.urlPlaceholder")}
          disabled={saving || !contactSupported}
          aria-invalid={Boolean(form.formState.errors.contact_url)}
          {...form.register("contact_url")}
        />
      </FormField>

      <FormField
        label={t("settings.publicContact.note")}
        htmlFor="settings-contact-note"
        hint={t("settings.publicContact.noteHint")}
        error={form.formState.errors.contact_note?.message}
      >
        <Input
          id="settings-contact-note"
          autoComplete="off"
          placeholder={t("settings.publicContact.notePlaceholder")}
          disabled={saving || !contactSupported}
          aria-invalid={Boolean(form.formState.errors.contact_note)}
          {...form.register("contact_note")}
        />
      </FormField>

      <FormField
        label={t("settings.publicContact.announcementText")}
        htmlFor="settings-announcement"
        hint={t("settings.publicContact.announcementHint")}
        error={form.formState.errors.announcement?.message}
        className="lg:col-span-2"
      >
        <Textarea
          id="settings-announcement"
          rows={4}
          className="min-h-24"
          placeholder={t("settings.publicContact.announcementPlaceholder")}
          disabled={saving || !announcementSupported}
          aria-invalid={Boolean(form.formState.errors.announcement)}
          {...form.register("announcement")}
        />
      </FormField>

      <div className="space-y-2 lg:col-span-2">
        <span className="text-sm">
          {t("settings.publicContact.announcementLevel")}
        </span>
        <RadioGroup
          value={level}
          onValueChange={(value) => {
            if (value !== "info" && value !== "warning") return;
            form.setValue("announcement_level", value, {
              shouldDirty: true,
              shouldTouch: true,
            });
          }}
          disabled={saving || !announcementSupported}
          aria-label={t("settings.publicContact.announcementLevel")}
          className="flex flex-wrap gap-x-6 gap-y-2"
        >
          <div className="flex items-center gap-2">
            <RadioGroupItem
              id="settings-announcement-level-info"
              value="info"
            />
            <label
              htmlFor="settings-announcement-level-info"
              className="text-sm"
            >
              {t("settings.publicContact.announcementInfo")}
            </label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem
              id="settings-announcement-level-warning"
              value="warning"
            />
            <label
              htmlFor="settings-announcement-level-warning"
              className="text-sm"
            >
              {t("settings.publicContact.announcementWarning")}
            </label>
          </div>
        </RadioGroup>
        {levelError ? (
          <p className="text-xs text-destructive">{levelError}</p>
        ) : null}
      </div>
    </SettingsGroup>
  );
}
