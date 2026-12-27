import { useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { ReactNode } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  ArrowUpCircleIcon,
  Link2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { FormField, FormRootError } from "@/components/FormField";
import {
  CopyButton,
  InfoNote,
  InfoNoteRow,
  ListError,
  ScrollFade,
  SkeletonCard,
} from "@/components/common";
import { AlertsCard } from "@/components/settings/AlertsCard";
import { ApiTokensCard } from "@/components/settings/ApiTokensCard";
import { BackupCard } from "@/components/settings/BackupCard";
import { RemoteBackupCard } from "@/components/settings/RemoteBackupCard";
import { CertificatesPanel } from "@/components/settings/CertificatesPanel";
import { PublicStatusCard } from "@/components/settings/PublicStatusCard";
import { PublicContactSection } from "@/components/settings/PublicContactSection";
import { MasterLocationSection } from "@/components/settings/MasterLocationSection";
import { RuleTemplatesPanel } from "@/components/settings/RuleTemplatesPanel";
import { SettingsSecretRecovery } from "@/components/settings/SettingsSecretRecovery";
import { SubscriptionTemplatesPanel } from "@/components/settings/SubscriptionTemplatesPanel";
import {
  SettingsGroup,
  SETTINGS_FULL_ROW,
} from "@/components/settings/SettingsGroup";
import {
  SettingsFormShell,
  SettingsSaveBar,
} from "@/components/settings/SettingsSaveBar";
import { UpdatesSection } from "@/components/settings/UpdatesSection";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import { ApiError, type Settings } from "@/lib/api";
import { errorText } from "@/lib/errors";
import {
  EXAMPLE_PLACEHOLDER_BASE,
  agentInstallCommandAvailable,
  exampleUrls,
  normalizePublicBaseUrl,
} from "@/lib/publicBase";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import {
  flagSettingValue,
  settingsFlag,
} from "@/lib/publicStatusSettings";
import {
  masterLocationErrorField,
  masterLocationPatch,
  masterLocationSupported,
  type MasterLocationErrorField,
} from "@/lib/masterLocation";
import { useSettings, useUpdateSettings } from "@/lib/queries";
import {
  publicContactErrorField,
  telegramSettingValue,
  type PublicContactErrorField,
} from "@/lib/publicSite";
import { secretRecoveryFromSettings } from "@/lib/settingsSecrets";
import {
  buildSecuritySettingsPatch,
  supportsLoginIpLock,
} from "@/lib/settingsCompat";
import {
  settingsGeneralSchema,
  settingsSecuritySchema,
  type SettingsGeneralValues,
  type SettingsSecurityValues,
} from "@/lib/schemas";
import {
  resolveSettingsTab,
  settingsTabParam,
  settingsTabNeedsSettings,
  type SettingsTabId,
} from "@/lib/settingsTabs";
import { DEFAULT_UPDATE_INTERVAL_HOURS } from "@/lib/updates";
import { cn } from "@/lib/utils";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { addVisitedTab, hasVisitedTab } from "@/lib/visitedTabs";
import { t, useI18n } from "@/i18n";

/** 设置接口与后端并行开发：404/403 给中文说明，不写 mock 数据。 */
function settingsErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return t("settings.notReady404");
    }
    if (error.status === 403) {
      return t("settings.forbidden");
    }
  }
  return errorText(error, fallback);
}

/** 常规 tab 的表单值：只含本 tab 提交的键。 */
function toGeneralFormValues(items: Settings): SettingsGeneralValues {
  return {
    panel_name: items.panel_name ?? "",
    // 旧版后端还没有这个键：默认一次一台，而不是让输入框空着。
    agent_upgrade_concurrency:
      items.agent_upgrade_concurrency == null
        ? "1"
        : String(items.agent_upgrade_concurrency),
    agent_base_url: items.agent_base_url ?? "",
    subscription_base_url: items.subscription_base_url ?? "",
    // 版本更新的两个设置项；旧后端缺键时与卡片原先的默认值一致。
    update_check_enabled: items.update_check_enabled ?? true,
    update_check_interval_hours:
      items.update_check_interval_hours == null
        ? String(DEFAULT_UPDATE_INTERVAL_HOURS)
        : String(items.update_check_interval_hours),
    // 公开状态页：总开关默认开启（与后端默认一致）；账期隐私开关是新增键，
    // 旧后端不返回时也按默认开启展示，但保存时不会提交（见 onSubmit）。
    public_status_enabled: settingsFlag(items.public_status_enabled, true),
    public_billing_visible: settingsFlag(items.public_billing_visible, true),
    // 资源趋势两个开关默认关闭；旧后端缺键时保持关闭，保存时也不会提交。
    public_server_metrics: settingsFlag(items.public_server_metrics, false),
    public_server_conn_process: settingsFlag(
      items.public_server_conn_process,
      false,
    ),
    // 主控位置：人工覆盖默认空（= 跟随自动探测），自动探测默认开、公开默认关。
    master_country_override: items.master_country_override ?? "",
    master_geo_auto: settingsFlag(items.master_geo_auto, true),
    master_geo_url: items.master_geo_url ?? "",
    public_master_location: settingsFlag(items.public_master_location, false),
    // 对外信息：旧后端缺键时按空值 / info 处理；保存时再按支持情况决定是否提交。
    contact_telegram: items.contact_telegram ?? "",
    contact_email: items.contact_email ?? "",
    contact_url: items.contact_url ?? "",
    contact_note: items.contact_note ?? "",
    announcement: items.announcement ?? "",
    announcement_level:
      items.announcement_level === "warning" ? "warning" : "info",
  };
}

/** 后端校验 code → 字段 + 可显示文案；未知 code 返回 null，交给通用错误处理。 */
const PUBLIC_CONTACT_ERROR_KEYS: Record<PublicContactErrorField, string> = {
  contact_telegram: "validation.contactTelegram",
  contact_email: "validation.contactEmail",
  contact_url: "validation.contactUrl",
  contact_note: "validation.contactNote",
  announcement: "validation.announcementMax",
  announcement_level: "validation.announcementLevel",
};

function publicContactError(
  error: unknown,
): { field: PublicContactErrorField | null; message: string } | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "settings.unknown_key") {
    // 旧后端不认这些键：不要只丢一句「请求失败」，管理员需要知道原因。
    return { field: null, message: t("settings.publicContact.unsupported") };
  }
  const field = publicContactErrorField(error.code);
  if (field === null) return null;
  return { field, message: t(PUBLIC_CONTACT_ERROR_KEYS[field]) };
}

/** 主控位置两个文本字段的后端错误 code → 表单字段。 */
const MASTER_LOCATION_ERROR_KEYS: Record<MasterLocationErrorField, string> = {
  master_country_override: "validation.masterCountryCode",
  master_geo_url: "validation.masterGeoUrl",
};

function masterLocationError(
  error: unknown,
): { field: MasterLocationErrorField; message: string } | null {
  if (!(error instanceof ApiError)) return null;
  const field = masterLocationErrorField(error.code);
  if (field === null) return null;
  return { field, message: t(MASTER_LOCATION_ERROR_KEYS[field]) };
}

interface AnnouncementBaseline {
  text: string;
  level: "info" | "warning";
}

function toAnnouncementBaseline(items: Settings): AnnouncementBaseline {
  return {
    text: items.announcement ?? "",
    level: items.announcement_level === "warning" ? "warning" : "info",
  };
}

/** 公告是否真的改了：只改空白不算，避免保存后误报「公告已更新」。 */
function announcementChanged(
  values: SettingsGeneralValues,
  baseline: AnnouncementBaseline,
): boolean {
  return (
    values.announcement.trim() !== baseline.text.trim() ||
    values.announcement_level !== baseline.level
  );
}

/** 安全 tab 的表单值：只含本 tab 提交的键。 */
function toSecurityFormValues(items: Settings): SettingsSecurityValues {
  return {
    login_max_attempts:
      items.login_max_attempts == null ? "" : String(items.login_max_attempts),
    login_lock_secs:
      items.login_lock_secs == null ? "" : String(items.login_lock_secs),
    // 键缺失（旧后端）时保持 false 且隐藏开关；只有后端真的返回 true 才开。
    login_ip_lock_enabled: items.login_ip_lock_enabled === true,
    session_ttl_hours:
      items.session_ttl_hours == null ? "" : String(items.session_ttl_hours),
  };
}

/** 输入过程中的即时预览：只有落在后端范围内才换算，避免误导。 */
function parseIntInRange(value: string, min: number, max: number) {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return parsed >= min && parsed <= max ? parsed : null;
}

/** 秒 → 人话：整小时说小时，整分钟说分钟，否则保留秒。 */
function lockDurationText(secs: number): string {
  if (secs % 3600 === 0)
    return t("settings.duration.hours", { n: secs / 3600 });
  if (secs % 60 === 0) return t("settings.duration.minutes", { n: secs / 60 });
  return t("settings.duration.seconds", { n: secs });
}

/** 锁定时长说明：能换算时补原始秒数，本身就按秒展示时不重复。 */
function lockHintText(secs: number | null): string {
  if (secs === null) return t("settings.security.lockHintDefault");
  const human = lockDurationText(secs);
  const secondsText = t("settings.duration.seconds", { n: secs });
  const detail =
    human === secondsText
      ? human
      : t("settings.security.lockDetail", {
          human,
          seconds: secondsText,
        });
  return t("settings.security.lockHintWith", { detail });
}

/** 小时 → 人话：超过一天时补上「天」，让 720 小时不再难读。 */
function sessionDurationText(hours: number): string {
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  if (days === 0) return t("settings.duration.hours", { n: hours });
  if (rest === 0)
    return t(
      days === 1
        ? "settings.duration.hoursWithOneDay"
        : "settings.duration.hoursWithDays",
      { hours, days },
    );
  return t("settings.duration.hoursWithDaysRest", { hours, days, rest });
}

function SettingsSkeleton({
  cards = 2,
  lines = 3,
}: {
  cards?: number;
  lines?: number;
}) {
  return (
    <div className="space-y-6" aria-busy="true">
      {Array.from({ length: cards }, (_, index) => (
        <SkeletonCard key={index} lines={lines} />
      ))}
    </div>
  );
}

function StateCard({
  icon: Icon,
  title,
  description,
  action,
  tone = "muted",
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  action: ReactNode;
  tone?: "muted" | "destructive";
}) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
        <div
          className={cn(
            "grid size-10 place-items-center rounded-full",
            tone === "destructive"
              ? "bg-destructive/10 text-destructive"
              : "bg-muted text-muted-foreground",
          )}
        >
          <Icon className="size-5" />
        </div>
        <div>
          <p className="text-sm font-medium">{title}</p>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">
            {description}
          </p>
        </div>
        {action}
      </CardContent>
    </Card>
  );
}

type SettingsQuery = ReturnType<typeof useSettings>;

function RetryButton({ query }: { query: SettingsQuery }) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => void query.refetch()}
      disabled={query.isFetching}
    >
      <RefreshCwIcon
        className={cn("size-3.5", query.isFetching && "animate-spin")}
      />
      {t("common.retry")}
    </Button>
  );
}

/**
 * 常规 / 安全两个 tab 共用同一份设置查询，但各自渲染四态。
 * 告警与备份卡片自己拉数据，不走这里。
 */
function SettingsPanelState({
  query,
  cards,
  lines,
  children,
}: {
  query: SettingsQuery;
  cards: number;
  lines?: number;
  children: (items: Settings) => ReactNode;
}) {
  if (query.isPending) return <SettingsSkeleton cards={cards} lines={lines} />;
  if (query.isError) {
    return (
      <Card className="py-0">
        <CardContent>
          <ListError
            title={t("settings.loadFailed")}
            message={settingsErrorText(query.error, t("settings.loadError"))}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </CardContent>
      </Card>
    );
  }
  if (!query.data || Object.keys(query.data).length === 0) {
    return (
      <StateCard
        icon={SlidersHorizontalIcon}
        title={t("settings.emptyTitle")}
        description={t("settings.emptyDesc")}
        action={<RetryButton query={query} />}
      />
    );
  }
  return <>{children(query.data)}</>;
}

function GeneralForm({ initial }: { initial: Settings }) {
  const { t: translate } = useI18n();
  const updateSettings = useUpdateSettings();
  const schema = useMemo(() => settingsGeneralSchema(translate), [translate]);
  const form = useForm<SettingsGeneralValues>({
    resolver: zodResolver(schema),
    defaultValues: toGeneralFormValues(initial),
  });
  // 页面级未保存保护：路由 / 刷新 / 关闭都会先确认；保存成功后 form.reset
  // 清掉 isDirty，guard 随之解除，不会拦保存后的导航。
  useUnsavedChangesGuard({
    open: true,
    dirty: form.formState.isDirty,
    pending: updateSettings.isPending,
  });

  // 切换语言后重新校验，让已经显示的错误跟着换语言。
  useEffect(() => {
    if (form.formState.isSubmitted) void form.trigger();
  }, [translate, form]);

  const concurrency = parseIntInRange(
    form.watch("agent_upgrade_concurrency"),
    1,
    5,
  );

  // 实时预览：跟随输入框的当前值（含尚未保存的编辑），
  // 空值或非法值用占位域名，不回退到当前访问地址。
  const agentBaseInput = form.watch("agent_base_url");
  const subscriptionBaseInput = form.watch("subscription_base_url");
  const examples = exampleUrls(agentBaseInput, subscriptionBaseInput);
  const agentExampleBase =
    normalizePublicBaseUrl(agentBaseInput.trim()) || EXAMPLE_PLACEHOLDER_BASE;
  const installExampleAvailable =
    agentInstallCommandAvailable(agentExampleBase);

  // 新设置项只有后端 GET 已经返回时才提交：旧后端会把未知键整单拒绝
  // （settings.unknown_key），不能让「公开状态页」卡拖垮常规表单的保存。
  const billingSupported = initial.public_billing_visible !== undefined;
  const metricsSupported = initial.public_server_metrics !== undefined;
  // 连接 / 进程是资源趋势的追加项：两个键都在才提交，避免半套能力被拒。
  const connProcessSupported =
    metricsSupported && initial.public_server_conn_process !== undefined;
  /**
   * 主控位置：旧后端完全不返回这些键。整块降级并且不提交，
   * 避免 `settings.unknown_key` 让常规表单的保存整单失败。
   */
  const masterSupported = masterLocationSupported(initial);
  const contactSupported =
    initial.contact_telegram !== undefined ||
    initial.contact_email !== undefined ||
    initial.contact_url !== undefined ||
    initial.contact_note !== undefined;
  const announcementSupported =
    initial.announcement !== undefined ||
    initial.announcement_level !== undefined;
  // 保存成功后用这份基线判断「这次是否真的改了公告」，避免把上一次保存
  // 误算成新改动，让公告没改也弹「已更新」。
  const announcementBaseline = useRef(toAnnouncementBaseline(initial));

  const onSubmit = form.handleSubmit(async (values) => {
    form.clearErrors("root");
    const announcementDidChange =
      announcementSupported &&
      announcementChanged(values, announcementBaseline.current);
    try {
      // 只 PATCH 常规 tab 的键：不提交整份对象，避免覆盖安全 tab 刚存的值。
      // 版本更新与公开状态页的设置项也并在这里，由底部同一条保存栏一次提交。
      const items = await updateSettings.mutateAsync({
        panel_name: values.panel_name.trim(),
        agent_upgrade_concurrency: Number(values.agent_upgrade_concurrency),
        agent_base_url: values.agent_base_url.trim(),
        subscription_base_url: values.subscription_base_url.trim(),
        update_check_enabled: values.update_check_enabled,
        update_check_interval_hours: Number(values.update_check_interval_hours),
        public_status_enabled: flagSettingValue(values.public_status_enabled),
        ...(billingSupported
          ? {
              public_billing_visible: flagSettingValue(
                values.public_billing_visible,
              ),
            }
          : {}),
        // 资源趋势是 JSON 布尔（后端 validate_bool），不能沿用 0/1 的 int 契约。
        ...(metricsSupported
          ? { public_server_metrics: values.public_server_metrics }
          : {}),
        ...(connProcessSupported
          ? { public_server_conn_process: values.public_server_conn_process }
          : {}),
        // 主控位置四键：旧后端不支持时展开为空对象，不提交未知键。
        ...masterLocationPatch(values, masterSupported),
        // 对外信息只有新后端返回过这些键时才提交；否则 unknown_key 会连累整单。
        ...(contactSupported
          ? {
              contact_telegram: telegramSettingValue(values.contact_telegram),
              contact_email: values.contact_email.trim(),
              contact_url: values.contact_url.trim(),
              contact_note: values.contact_note.trim(),
            }
          : {}),
        ...(announcementSupported
          ? {
              announcement: values.announcement.trim(),
              announcement_level: values.announcement_level,
            }
          : {}),
      });
      // PATCH 返回的 items 是权威值：回填表单（同时清掉脏标记），缓存已由 hook 更新。
      form.reset(toGeneralFormValues(items));
      announcementBaseline.current = toAnnouncementBaseline(items);
      toast.success(
        announcementDidChange
          ? t("settings.publicContact.announcementSaved")
          : t("settings.general.saved"),
      );
    } catch (error) {
      // 后端按字段返回稳定 code：把错误放回对应输入框，而不是只丢一条 toast。
      const mapped = masterLocationError(error) ?? publicContactError(error);
      const message =
        mapped?.message ?? settingsErrorText(error, t("settings.saveError"));
      if (mapped?.field) {
        form.setError(mapped.field, { message });
      } else {
        form.setError("root", { message });
      }
      toast.error(message);
    }
  });

  const concurrencyHint = concurrency
    ? t("settings.agentUpgrade.concurrencyHintWith", { n: concurrency })
    : t("settings.agentUpgrade.concurrencyHintDefault");

  return (
    <SettingsFormShell
      footer={
        <SettingsSaveBar
          formId="settings-general-form"
          pending={updateSettings.isPending}
          dirty={form.formState.isDirty}
        />
      }
    >
      <form
        id="settings-general-form"
        className="grid grid-cols-1 gap-6 md:grid-cols-2 md:items-stretch"
        onSubmit={onSubmit}
      >
        {/*
          顺序固定为：面板 → 版本更新 → 对外地址 → Agent 升级 → 公开状态页
          → 主控位置 → 对外信息，桌面端与 390 单列完全一致，不为并排调整卡片顺序。
          ≥768px 时只把语义相邻、高度接近的「版本更新 + 对外地址」并排
          （正文 222/221px < 260px；整卡 316/311px，并排后等高，差 5px）；
          其余卡片保持整宽：面板、Agent 升级各占一行，公开状态页内部已经是
          双列，外层再并排会过窄。
          版本更新的两个设置项也在这里，由底部同一条保存栏统一提交。
        */}
        <SettingsGroup
          icon={SlidersHorizontalIcon}
          title={t("settings.panel.title")}
          className="md:col-span-2"
        >
          <FormField
            label={t("settings.panel.name")}
            htmlFor="settings-panel-name"
            required
            hint={t("settings.panel.nameHint")}
            error={form.formState.errors.panel_name?.message}
          >
            <Input
              id="settings-panel-name"
              autoComplete="off"
              placeholder={t("settings.panel.namePlaceholder")}
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(form.formState.errors.panel_name)}
              {...form.register("panel_name")}
            />
          </FormField>
        </SettingsGroup>

        <UpdatesSection
          form={form}
          saving={updateSettings.isPending}
          className="h-full md:col-start-1 md:row-start-2"
        />

        <SettingsGroup
          icon={Link2Icon}
          title={t("settings.publicBase.title")}
          className="h-full md:col-start-2 md:row-start-2"
        >
          <FormField
            label={t("settings.publicBase.agent")}
            htmlFor="settings-agent-base-url"
            hint={t("settings.publicBase.agentHint")}
            error={form.formState.errors.agent_base_url?.message}
          >
            <Input
              id="settings-agent-base-url"
              autoComplete="off"
              placeholder={t("settings.publicBase.agentPlaceholder")}
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(form.formState.errors.agent_base_url)}
              {...form.register("agent_base_url")}
            />
          </FormField>

          <FormField
            label={t("settings.publicBase.subscription")}
            htmlFor="settings-subscription-base-url"
            hint={t("settings.publicBase.subscriptionHint")}
            error={form.formState.errors.subscription_base_url?.message}
          >
            <Input
              id="settings-subscription-base-url"
              autoComplete="off"
              placeholder={t("settings.publicBase.subscriptionPlaceholder")}
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(
                form.formState.errors.subscription_base_url,
              )}
              {...form.register("subscription_base_url")}
            />
          </FormField>

          {/* 示例链接是只读参考，不是输入项：独占一整行，用提示块与表单字段区分。 */}
          <InfoNote
            className={SETTINGS_FULL_ROW}
            title={t("settings.publicBase.examples")}
          >
            {installExampleAvailable ? (
              <>
                <InfoNoteRow
                  label={t("settings.publicBase.agentPreview")}
                  code={examples.installCommand}
                  action={
                    <CopyButton
                      value={examples.installCommand}
                      label={t("settings.publicBase.agentPreview")}
                    />
                  }
                />
                <p
                  data-slot="settings-install-token-note"
                  className="text-muted-foreground"
                >
                  {t("settings.publicBase.agentPreviewHint")}
                </p>
              </>
            ) : (
              <p
                data-slot="settings-install-unavailable"
                role="status"
                className="text-warning"
              >
                {t("settings.publicBase.installUnavailable", {
                  base: agentExampleBase,
                })}
              </p>
            )}
            <InfoNoteRow
              label={t("settings.publicBase.subscriptionPreview")}
              code={examples.subscriptionLink}
              action={
                <CopyButton
                  value={examples.subscriptionLink}
                  label={t("settings.publicBase.subscriptionPreview")}
                />
              }
            />
          </InfoNote>
        </SettingsGroup>

        <SettingsGroup
          icon={ArrowUpCircleIcon}
          title={t("settings.agentUpgrade.title")}
          className="md:col-span-2"
        >
          <FormField
            label={t("settings.agentUpgrade.concurrency")}
            htmlFor="settings-agent-upgrade-concurrency"
            required
            hint={concurrencyHint}
            error={form.formState.errors.agent_upgrade_concurrency?.message}
          >
            <Input
              id="settings-agent-upgrade-concurrency"
              inputMode="numeric"
              placeholder="1"
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(
                form.formState.errors.agent_upgrade_concurrency,
              )}
              {...form.register("agent_upgrade_concurrency")}
            />
          </FormField>
        </SettingsGroup>

        {/*
          公开状态页：总开关、公开节点白名单、账期隐私开关。后两组只在总开关
          开启时可编辑；白名单有独立对话框与 PUT，其余两项随底部保存栏提交。
        */}
        <PublicStatusCard
          form={form}
          saving={updateSettings.isPending}
          billingSupported={billingSupported}
          metricsSupported={metricsSupported}
          connProcessSupported={connProcessSupported}
          className="md:col-span-2"
        />

        {/* 主控位置：自动探测结果 / 人工覆盖 / 探测开关与端点 / 是否公开。 */}
        <MasterLocationSection
          form={form}
          initial={initial}
          saving={updateSettings.isPending}
        />

        {/* 对外信息：联系方式与公告，随底部保存栏一次提交。 */}
        <PublicContactSection
          form={form}
          initial={initial}
          saving={updateSettings.isPending}
        />

        {form.formState.errors.root?.message ? (
          <div className="md:col-span-2">
            <FormRootError message={form.formState.errors.root.message} />
          </div>
        ) : null}

      </form>
    </SettingsFormShell>
  );
}

function SecurityForm({
  initial,
  before,
}: {
  initial: Settings;
  /** 安全卡上方的 API 访问卡；跟表单一起滚动，底条才能固定在底部。 */
  before?: ReactNode;
}) {
  const { t: translate } = useI18n();
  const updateSettings = useUpdateSettings();
  const schema = useMemo(() => settingsSecuritySchema(translate), [translate]);
  // 旧后端不返回 `login_ip_lock_enabled`：不显示开关、提交时也省略该键，
  // 避免 settings.unknown_key 让整次安全设置保存失败。
  const loginIpLockSupported = supportsLoginIpLock(initial);
  const form = useForm<SettingsSecurityValues>({
    resolver: zodResolver(schema),
    defaultValues: toSecurityFormValues(initial),
  });
  useUnsavedChangesGuard({
    open: true,
    dirty: form.formState.isDirty,
    pending: updateSettings.isPending,
  });

  // 切换语言后重新校验，让已经显示的错误跟着换语言。
  useEffect(() => {
    if (form.formState.isSubmitted) void form.trigger();
  }, [translate, form]);

  const attempts = parseIntInRange(form.watch("login_max_attempts"), 1, 20);
  const lockSecs = parseIntInRange(form.watch("login_lock_secs"), 60, 86400);
  const ttlHours = parseIntInRange(form.watch("session_ttl_hours"), 1, 720);

  const onSubmit = form.handleSubmit(async (values) => {
    form.clearErrors("root");
    try {
      // 只 PATCH 安全 tab 的键：不提交整份对象，避免覆盖常规 tab 刚存的值。
      const items = await updateSettings.mutateAsync(
        buildSecuritySettingsPatch(values, { loginIpLockSupported }),
      );
      // PATCH 返回的 items 是权威值：回填表单（同时清掉脏标记），缓存已由 hook 更新。
      form.reset(toSecurityFormValues(items));
      toast.success(t("settings.security.saved"));
    } catch (error) {
      const message = settingsErrorText(error, t("settings.saveError"));
      form.setError("root", { message });
      toast.error(message);
    }
  });

  const attemptsHint =
    attempts && lockSecs
      ? t("settings.security.attemptsHintWith", {
          n: attempts,
          duration: lockDurationText(lockSecs),
        })
      : t("settings.security.attemptsHint");

  const lockHint = lockHintText(lockSecs);

  const sessionHint = ttlHours
    ? t("settings.security.sessionHintWith", {
        duration: sessionDurationText(ttlHours),
      })
    : t("settings.security.sessionHintDefault");

  return (
    <SettingsFormShell
      footer={
        <SettingsSaveBar
          formId="settings-security-form"
          pending={updateSettings.isPending}
          dirty={form.formState.isDirty}
        />
      }
    >
      {before ?? null}
      <form
        id="settings-security-form"
        className="space-y-6"
        onSubmit={onSubmit}
      >
        {/* 与常规 tab 同一套布局：每个分组一张独立卡片，组内两列、字段内部上下堆叠。 */}
        <SettingsGroup
          icon={ShieldCheckIcon}
          title={t("settings.security.title")}
        >
          {/* 失败上限与锁定时长是同一套登录限流策略，并排；会话有效期是另一件事，独占一行。 */}
          <FormField
            label={t("settings.security.attempts")}
            htmlFor="settings-login-max-attempts"
            required
            hint={attemptsHint}
            error={form.formState.errors.login_max_attempts?.message}
          >
            <Input
              id="settings-login-max-attempts"
              inputMode="numeric"
              placeholder="5"
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(form.formState.errors.login_max_attempts)}
              {...form.register("login_max_attempts")}
            />
          </FormField>

          <FormField
            label={t("settings.security.lock")}
            htmlFor="settings-login-lock-secs"
            required
            hint={lockHint}
            error={form.formState.errors.login_lock_secs?.message}
          >
            <Input
              id="settings-login-lock-secs"
              inputMode="numeric"
              placeholder="900"
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(form.formState.errors.login_lock_secs)}
              {...form.register("login_lock_secs")}
            />
          </FormField>

          {loginIpLockSupported ? (
            <FormField
              label={t("settings.security.ipLock")}
              htmlFor="settings-login-ip-lock-enabled"
              hint={t("settings.security.ipLockHint")}
            >
              <Switch
                id="settings-login-ip-lock-enabled"
                checked={form.watch("login_ip_lock_enabled") === true}
                disabled={updateSettings.isPending}
                onCheckedChange={(checked) =>
                  form.setValue("login_ip_lock_enabled", checked, {
                    shouldDirty: true,
                  })
                }
              />
            </FormField>
          ) : null}

          {/* 会话有效期与登录限流是两件事：不并排，跨两列独占一整行。 */}
          <FormField
            label={t("settings.security.session")}
            htmlFor="settings-session-ttl-hours"
            required
            className={SETTINGS_FULL_ROW}
            hint={sessionHint}
            error={form.formState.errors.session_ttl_hours?.message}
          >
            <Input
              id="settings-session-ttl-hours"
              inputMode="numeric"
              placeholder="24"
              disabled={updateSettings.isPending}
              aria-invalid={Boolean(form.formState.errors.session_ttl_hours)}
              {...form.register("session_ttl_hours")}
            />
          </FormField>
        </SettingsGroup>

        <FormRootError message={form.formState.errors.root?.message} />
      </form>
    </SettingsFormShell>
  );
}

/** tab 顺序即 URL 回落的顺序（第一个是默认 tab）。 */
const SETTINGS_TABS = [
  {
    value: "general",
    labelKey: "settings.tabs.regular",
  },
  {
    value: "security",
    labelKey: "settings.tabs.security",
  },
  {
    value: "alerts",
    labelKey: "settings.tabs.alerts",
  },
  {
    value: "backup",
    labelKey: "settings.tabs.backup",
  },
  {
    value: "templates",
    labelKey: "settings.tabs.templates",
  },
  {
    value: "subscription-templates",
    labelKey: "settings.tabs.subscriptionTemplates",
  },
  {
    value: "certificates",
    labelKey: "settings.tabs.certificates",
  },
] as const satisfies readonly {
  value: SettingsTabId;
  labelKey: string;
}[];

export default function SettingsPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const [searchParams, setSearchParams] = useSearchParams();
  // URL 是 tab 的唯一来源：刷新、前进/后退、外部链接都保持在同一个 tab。
  const tab = resolveSettingsTab(searchParams.get("tab"));
  // 首次激活才挂载内容（避免一进设置页就并发请求所有 tab 的接口）；访问过
  // 的 tab 继续保留在 DOM 里，切走再切回时表单草稿 / 列表状态不丢。
  const [visitedTabs, setVisitedTabs] = useState<readonly SettingsTabId[]>([
    tab,
  ]);
  useEffect(() => {
    setVisitedTabs((previous) => addVisitedTab(previous, tab));
  }, [tab]);
  // 模板 / 证书三个列表 tab 不读 /settings：按当前 tab 门控，减少首屏请求。
  const settings = useSettings({ enabled: settingsTabNeedsSettings(tab) });
  // 后端始终 200：秘密解不开通过顶层 secret_errors 暴露（已在 useSettings
  // 合并到 items 上），不再走 isError 分支。
  const secretFailure = secretRecoveryFromSettings(settings.data);
  function handleTabChange(value: string) {
    const nextTab = resolveSettingsTab(value);
    setVisitedTabs((previous) => addVisitedTab(previous, nextTab));
    const next = new URLSearchParams(searchParams);
    const param = settingsTabParam(nextTab);
    if (param === null) next.delete("tab");
    else next.set("tab", param);
    // 默认 tab 不写参数；`?tab=bogus` 这类非法值也在切换时被清掉。
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }

  return (
    <div className="animate-in space-y-6 fade-in-0 slide-in-from-bottom-1 duration-150">
      <div>
        <h1 className="text-xl leading-tight font-semibold tracking-tight">
          {t("settings.title")}
        </h1>
      </div>

      <ApplyPendingNotice watcher={applyWatch} />

      {secretFailure ? (
        <SettingsSecretRecovery
          failure={secretFailure}
          onRetried={() => void settings.refetch()}
        />
      ) : null}

      <Tabs value={tab} onValueChange={handleTabChange} className="gap-4">
        <ScrollFade className="max-w-full">
          <TabsList
            aria-label={t("settings.tabs.ariaLabel")}
            className="w-max max-w-none"
          >
            {SETTINGS_TABS.map((option) => (
              <TabsTrigger key={option.value} value={option.value}>
                {t(option.labelKey)}
              </TabsTrigger>
            ))}
          </TabsList>
        </ScrollFade>

        {/*
          只在首次激活时挂载：未访问的 tab 不发任何请求。访问过的 tab 用
          forceMount 保留内容，切走再切回时表单、筛选与已加载结果都还在；
          非激活面板由 data-[state=inactive] 隐藏。
        */}
        <TabsContent
          value="general"
          forceMount={hasVisitedTab(visitedTabs, "general") || undefined}
          aria-label={t("settings.tabs.regular")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* 版本更新卡由 GeneralForm 内部渲染，两个设置项随同一份表单提交。 */}
          <SettingsPanelState query={settings} cards={1} lines={8}>
            {(items) => <GeneralForm initial={items} />}
          </SettingsPanelState>
        </TabsContent>

        <TabsContent
          value="security"
          forceMount={hasVisitedTab(visitedTabs, "security") || undefined}
          aria-label={t("settings.tabs.security")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* 设置未就绪时仍单独展示 API 卡；就绪后让它随安全表单一起滚动。 */}
          {!settings.isPending &&
          !settings.isError &&
          settings.data &&
          Object.keys(settings.data).length > 0 ? null : (
            <ApiTokensCard />
          )}
          <SettingsPanelState query={settings} cards={1}>
            {(items) => (
              <SecurityForm initial={items} before={<ApiTokensCard />} />
            )}
          </SettingsPanelState>
        </TabsContent>

        <TabsContent
          value="alerts"
          forceMount={hasVisitedTab(visitedTabs, "alerts") || undefined}
          aria-label={t("settings.tabs.alerts")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* P13：告警通知独立于主表单，自己拉设置、保存并发送测试消息。 */}
          <AlertsCard />
        </TabsContent>

        <TabsContent
          value="backup"
          forceMount={hasVisitedTab(visitedTabs, "backup") || undefined}
          aria-label={t("settings.tabs.backup")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* P7：备份与恢复独立于设置表单，自己拉 info 并处理四态。 */}
          <BackupCard />
          {/* 异地备份（WebDAV）：独立卡片，自己拉设置与远端状态。 */}
          <RemoteBackupCard />
        </TabsContent>

        <TabsContent
          value="templates"
          forceMount={hasVisitedTab(visitedTabs, "templates") || undefined}
          aria-label={t("settings.tabs.templates")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* 原 /rules 页：列表、对话框与四态整体搬进 tab，内部逻辑不变。 */}
          <RuleTemplatesPanel />
        </TabsContent>

        <TabsContent
          value="subscription-templates"
          forceMount={
            hasVisitedTab(visitedTabs, "subscription-templates") || undefined
          }
          aria-label={t("settings.tabs.subscriptionTemplates")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          <SubscriptionTemplatesPanel />
        </TabsContent>

        <TabsContent
          value="certificates"
          forceMount={hasVisitedTab(visitedTabs, "certificates") || undefined}
          aria-label={t("settings.tabs.certificates")}
          className="space-y-4 data-[state=inactive]:hidden"
        >
          {/* 原 /certificates 页：列表、对话框与四态整体搬进 tab，内部逻辑不变。 */}
          <CertificatesPanel />
        </TabsContent>
      </Tabs>
    </div>
  );
}
