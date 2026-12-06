import type { UseFormReturn } from "react-hook-form";
import { InfoIcon, MapPinIcon } from "lucide-react";
import { CountrySelect } from "@/components/common/CountrySelect";
import { InfoNote } from "@/components/common";
import { FormField } from "@/components/FormField";
import {
  SETTINGS_FULL_ROW,
  SettingsGroup,
} from "@/components/settings/SettingsGroup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { Settings } from "@/lib/api";
import { countryCodeToFlag } from "@/lib/country";
import {
  masterCountryDisplay,
  masterLocationSupported,
} from "@/lib/masterLocation";
import type { SettingsGeneralValues } from "@/lib/schemas";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/**
 * 设置 → 常规 →「主控位置」。
 *
 * 五个设置键（人工覆盖 / 自动探测结果 / 自动探测开关 / 自定义端点 / 是否公开）
 * 都属于「常规」表单，由底部同一条保存栏提交；这里不另设保存按钮。
 *
 * 自动探测结果只读：它由后端后台任务每 24 小时写入，客户端不能伪造。
 * 人工覆盖为空时公开页回退到探测结果，所以「清空」就是「回到自动」。
 *
 * 旧后端不返回这些键时整块降级成「当前后端不支持」，保存时也不会把未知键
 * 塞进 PATCH（那会让后端以 `settings.unknown_key` 拒绝整单）。
 */
export function MasterLocationSection({
  form,
  initial,
  saving,
}: {
  form: UseFormReturn<SettingsGeneralValues>;
  initial: Settings;
  saving: boolean;
}) {
  const { t, locale } = useI18n();
  const supported = masterLocationSupported(initial);
  const detected = masterCountryDisplay(initial.master_country_detected, locale);
  const detectedFlag = detected ? countryCodeToFlag(detected.code) : null;
  const auto = form.watch("master_geo_auto");
  const override = form.watch("master_country_override");

  return (
    <SettingsGroup
      icon={MapPinIcon}
      title={t("settings.masterLocation.title")}
      description={t("settings.masterLocation.desc")}
      className="md:col-span-2"
    >
      {supported ? null : (
        <div className={SETTINGS_FULL_ROW}>
          <Alert>
            <InfoIcon aria-hidden="true" />
            <AlertDescription>
              {t("settings.masterLocation.unsupported")}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {/* 自动探测结果：只读参考，用提示块而不是输入框，避免被误认为可编辑。 */}
      <InfoNote
        className={SETTINGS_FULL_ROW}
        title={t("settings.masterLocation.detected")}
      >
        <div
          data-slot="settings-master-detected"
          data-detected-country={detected?.code ?? ""}
          className="flex min-w-0 items-center gap-2 text-sm"
        >
          {detected ? (
            <>
              {detectedFlag ? <span aria-hidden="true">{detectedFlag}</span> : null}
              <span className="min-w-0 truncate">{detected.name}</span>
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-muted-foreground">
                {detected.code}
              </code>
            </>
          ) : (
            <span className="text-muted-foreground">
              {t("settings.masterLocation.notDetected")}
            </span>
          )}
        </div>
      </InfoNote>

      {/* 人工覆盖：可搜索、可清空；清空即回到自动探测结果。 */}
      <FormField
        label={t("settings.masterLocation.override")}
        htmlFor="settings-master-country-override"
        hint={t("settings.masterLocation.overrideHint")}
        error={form.formState.errors.master_country_override?.message}
      >
        <CountrySelect
          id="settings-master-country-override"
          value={override}
          disabled={saving || !supported}
          invalid={Boolean(form.formState.errors.master_country_override)}
          triggerClassName="w-full"
          ariaLabel={t("settings.masterLocation.override")}
          placeholder={t("settings.masterLocation.overridePlaceholder")}
          searchPlaceholder={t("settings.masterLocation.searchPlaceholder")}
          clearLabel={t("settings.masterLocation.clear")}
          onChange={(next) => {
            form.setValue("master_country_override", next, {
              shouldDirty: true,
              shouldTouch: true,
              shouldValidate: true,
            });
          }}
        />
      </FormField>

      {/* 公开开关与人工覆盖同排：两者都只影响「对外展示哪个国家」。 */}
      <div className="space-y-2">
        <Label
          htmlFor="settings-public-master-location"
          className={cn(supported && "cursor-pointer")}
        >
          {t("settings.masterLocation.public")}
        </Label>
        <Switch
          id="settings-public-master-location"
          checked={form.watch("public_master_location")}
          disabled={saving || !supported}
          onCheckedChange={(next) => {
            form.setValue("public_master_location", next === true, {
              shouldDirty: true,
              shouldTouch: true,
            });
          }}
        />
        <p className="text-xs text-muted-foreground">
          {t("settings.masterLocation.publicNote")}
        </p>
      </div>

      {/* 自动探测开关与自定义端点同组：关闭探测后端点留空即可，输入随之禁用。 */}
      <div className="space-y-2">
        <Label
          htmlFor="settings-master-geo-auto"
          className={cn(supported && "cursor-pointer")}
        >
          {t("settings.masterLocation.auto")}
        </Label>
        <Switch
          id="settings-master-geo-auto"
          checked={auto}
          disabled={saving || !supported}
          onCheckedChange={(next) => {
            form.setValue("master_geo_auto", next === true, {
              shouldDirty: true,
              shouldTouch: true,
            });
          }}
        />
        <p className="text-xs text-muted-foreground">
          {t("settings.masterLocation.autoHint")}
        </p>
      </div>

      <FormField
        label={t("settings.masterLocation.geoUrl")}
        htmlFor="settings-master-geo-url"
        hint={t("settings.masterLocation.geoUrlHint")}
        error={form.formState.errors.master_geo_url?.message}
      >
        <Input
          id="settings-master-geo-url"
          type="url"
          autoComplete="off"
          placeholder={t("settings.masterLocation.geoUrlPlaceholder")}
          disabled={saving || !supported || !auto}
          aria-invalid={Boolean(form.formState.errors.master_geo_url)}
          {...form.register("master_geo_url")}
        />
      </FormField>
    </SettingsGroup>
  );
}
