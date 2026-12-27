import { useEffect, useMemo } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { FormField, FormRootError } from "@/components/FormField";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { RuleTemplateBindingField } from "@/components/rules/RuleTemplateBindingField";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ChainTemplateMultiSelectField } from "@/components/chains/ChainTemplateMultiSelectField";
import { PackageNodeScopeField } from "@/components/packages/PackageNodeScopeField";
import { ServerMultiSelectField } from "@/components/servers/ServerMultiSelectField";
import { ApiError } from "@/lib/api";
import type {
  CreatePackageInput,
  Package,
  UpdatePackageStoreInput,
} from "@/lib/api";
import { errorText } from "@/lib/errors";
import { bytesToGbInput, parseGbInput } from "@/lib/format";
import { ruleTemplateInputValue } from "@/lib/ruleBindings";
import { SubscriptionTemplateBindingField } from "@/components/subscriptions/SubscriptionTemplateBindingField";
import { subscriptionTemplateInputValue } from "@/lib/subscriptionTemplates";
import {
  useCreatePackage,
  useRuleTemplates,
  useSubscriptionTemplates,
  useUpdatePackage,
} from "@/lib/queries";
import { ruleTemplateErrorText } from "@/lib/ruleTemplates";
import {
  packageFormSchema,
  type PackageFormValues,
  type PackageNodeScope,
} from "@/lib/schemas";
import { kbpsToMbpsInput, mbpsInputToKbps } from "@/lib/speed";
import {
  centsToPriceYuanInput,
  priceYuanToCents,
} from "@/lib/store";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { t, useI18n } from "@/i18n";

interface PackageFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packageItem?: Package;
}

/**
 * 回填三态：直接看后端给的 `node_scope`。
 *
 * 不再从 `node_ids` / `node_count` 反推：系统里一个节点都没有时，
 * 「全部」与「一个都不给」会得到同样的空数组和 0，无法区分。
 * `all` → 全部；`custom` 且 node_ids 非空 → 指定；`custom` 且为空 → 不给。
 */
function packageNodeScope(item: Package): PackageNodeScope {
  if (item.node_scope === "all") return "all";
  return item.node_ids.length > 0 ? "selected" : "none";
}

export function PackageFormDialog({
  open,
  onOpenChange,
  packageItem,
}: PackageFormDialogProps) {
  const { t: translate } = useI18n();
  const createPackage = useCreatePackage();
  const updatePackage = useUpdatePackage();
  const ruleTemplates = useRuleTemplates();
  const templates = ruleTemplates.data ?? [];
  const ruleTemplateError =
    ruleTemplates.isError && templates.length === 0
      ? ruleTemplateErrorText(ruleTemplates.error)
      : null;
  const subscriptionTemplates = useSubscriptionTemplates();
  const subTemplates = subscriptionTemplates.data ?? [];
  const subscriptionTemplateError =
    subscriptionTemplates.isError && subTemplates.length === 0
      ? errorText(
          subscriptionTemplates.error,
          t("subscriptionTemplates.loadError"),
        )
      : null;
  const editing = Boolean(packageItem);
  const pending = editing
    ? updatePackage.isPending
    : createPackage.isPending;

  const schema = useMemo(() => packageFormSchema(translate), [translate]);
  const form = useForm<PackageFormValues>({
    resolver: zodResolver(schema),
    defaultValues: packageItem
      ? {
          name: packageItem.name,
          quota_gb: bytesToGbInput(packageItem.quota_bytes),
          speed_limit_mbps: kbpsToMbpsInput(packageItem.speed_limit_kbps),
          period_days: packageItem.period_days
            ? String(packageItem.period_days)
            : "",
          direction: packageItem.direction,
          node_ratio: String(packageItem.node_ratio),
          node_scope: packageNodeScope(packageItem),
          node_ids: packageItem.node_ids,
          rule_template_id: packageItem.rule_template_id ?? "",
          subscription_template_id: packageItem.subscription_template_id ?? "",
          forward_limit: String(packageItem.forward_limit ?? 0),
          forward_server_ids: packageItem.forward_server_ids ?? [],
          chain_limit: String(packageItem.chain_limit ?? 0),
          chain_template_ids: packageItem.chain_template_ids ?? [],
          store_visible: packageItem.store_visible === true,
          store_price_yuan: centsToPriceYuanInput(packageItem.price_cents),
          store_sort: String(packageItem.store_sort ?? 0),
          store_note: packageItem.store_note ?? "",
        }
      : {
          name: "",
          quota_gb: "",
          speed_limit_mbps: "",
          period_days: "",
          direction: "both",
          node_ratio: "1",
          node_scope: "all",
          node_ids: [],
          rule_template_id: "",
          subscription_template_id: "",
          forward_limit: "0",
          forward_server_ids: [],
          chain_limit: "0",
          chain_template_ids: [],
          store_visible: false,
          store_price_yuan: "",
          store_sort: "0",
          store_note: "",
        },
  });

  // 切换语言后重新校验，让已显示的错误跟着换语言。
  useEffect(() => {
    if (form.formState.isSubmitted) void form.trigger();
  }, [translate, form]);

  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty: form.formState.isDirty,
    pending,
    onOpenChange,
  });

  const nodeScope = form.watch("node_scope");
  const selectedNodeIds = form.watch("node_ids");
  const nodeScopeError =
    form.formState.errors.node_scope?.message ??
    form.formState.errors.node_ids?.message;

  const onSubmit = form.handleSubmit(async (values) => {
    form.clearErrors("root");

    // 三态转换：全部 → 新建省略 / 编辑传 null；指定 → 数组；不给 → 空数组。
    const scopeFields: Pick<CreatePackageInput, "node_ids"> =
      values.node_scope === "selected"
        ? { node_ids: values.node_ids }
        : values.node_scope === "none"
          ? { node_ids: [] }
          : {};

    // 商店字段与套餐本体同一个请求、同一个事务保存（5B 契约）：不再单独
    // 调 `PATCH /packages/{id}/store`，避免套餐已保存但商店字段失败的部分成功。
    const storeInput: UpdatePackageStoreInput = {
      store_visible: values.store_visible,
      price_cents: priceYuanToCents(values.store_price_yuan),
      store_sort: values.store_sort.trim() ? Number(values.store_sort) : 0,
      store_note: values.store_note.trim() ? values.store_note.trim() : null,
    };

    const input: CreatePackageInput = {
      name: values.name,
      quota_bytes: parseGbInput(values.quota_gb),
      period_days: values.period_days.trim()
        ? Number(values.period_days)
        : null,
      direction: values.direction,
      node_ratio: Number(values.node_ratio),
      // 单位换算只在 lib/speed.ts 里发生；空 / 0 → 0，后端按「不限」处理。
      speed_limit_kbps: mbpsInputToKbps(values.speed_limit_mbps),
      // 空选项 → 显式 null（回落到全局默认），而不是省略字段。
      rule_template_id: ruleTemplateInputValue(values.rule_template_id),
      // 空选项 → 显式 null（使用内置分组），而不是省略字段。
      subscription_template_id: subscriptionTemplateInputValue(
        values.subscription_template_id,
      ),
      // 空串 = 0（不支持自助转发）；编辑时也要显式发送，才能把旧值清掉。
      forward_limit: values.forward_limit.trim()
        ? Number(values.forward_limit)
        : 0,
      forward_server_ids: values.forward_server_ids,
      // 空串 = 0（不支持自助建链）；编辑时也要显式发送，才能把旧值清掉。
      chain_limit: values.chain_limit.trim() ? Number(values.chain_limit) : 0,
      chain_template_ids: values.chain_template_ids,
      ...scopeFields,
      // 四个商店字段随主请求一起发送（字段名固定，见 5B 契约）。
      store_visible: storeInput.store_visible,
      price_cents: storeInput.price_cents,
      store_sort: storeInput.store_sort,
      store_note: storeInput.store_note,
    };

    try {
      if (packageItem) {
        await updatePackage.mutateAsync({
          id: packageItem.id,
          input:
            values.node_scope === "all"
              ? { ...input, node_ids: null }
              : input,
        });
      } else {
        await createPackage.mutateAsync(input);
      }
    } catch (error) {
      const message = errorText(error, t("packages.form.error"));
      // 保存失败（含上架无价 / 零节点 / 备注过长等后端校验）必须留在表单里：
      // 不关窗、不报成功；能对应到字段的错误放回字段，其余放表单根错误。
      const storeField: "store_price_yuan" | "store_note" | null =
        error instanceof ApiError
          ? error.code === "store.price_invalid"
            ? "store_price_yuan"
            : error.code === "store.note_too_long"
              ? "store_note"
              : null
          : null;
      if (storeField) {
        form.setError(storeField, { message });
        document
          .getElementById(
            storeField === "store_price_yuan"
              ? "package-store-price"
              : "package-store-note",
          )
          ?.scrollIntoView({ block: "center" });
      } else {
        form.setError("root", { message });
        if (error instanceof ApiError && error.code === "package.store_no_nodes") {
          document
            .getElementById("package-store-visible")
            ?.scrollIntoView({ block: "center" });
        }
      }
      toast.error(message);
      return;
    }

    // 单请求成功才关窗；失败路径已在上面 return，弹窗保持打开。
    toast.success(
      packageItem
        ? t("packages.form.updated")
        : t("packages.form.created", { name: values.name }),
    );
    onOpenChange(false);
  }, (errors) => {
    // 商店区块在表单最底部：价格校验失败时把字段滚进视野，
    // 避免用户点了保存却看不到「为什么没提交」。
    if (errors.store_price_yuan) {
      document
        .getElementById("package-store-price")
        ?.scrollIntoView({ block: "center" });
    }
  });

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b border-border px-4 py-4 pr-12 sm:px-6">
          <DialogTitle>
            {editing ? t("packages.form.editTitle") : t("packages.form.createTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("packages.form.desc")}
          </DialogDescription>
        </DialogHeader>

        <form
          id="package-form"
          className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6"
          onSubmit={onSubmit}
        >
          <FormField
            label={t("packages.form.name")}
            htmlFor="package-name"
            required
            error={form.formState.errors.name?.message}
          >
            <Input
              id="package-name"
              placeholder={t("packages.form.namePlaceholder")}
              autoComplete="off"
              disabled={pending}
              aria-invalid={Boolean(form.formState.errors.name)}
              {...form.register("name")}
            />
          </FormField>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              label={t("packages.form.quota")}
              htmlFor="package-quota"
              hint={t("packages.form.quotaHint")}
              error={form.formState.errors.quota_gb?.message}
            >
              <Input
                id="package-quota"
                inputMode="decimal"
                placeholder={t("packages.form.quotaPlaceholder")}
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.quota_gb)}
                {...form.register("quota_gb")}
              />
            </FormField>

            <FormField
              label={t("packages.form.period")}
              htmlFor="package-period"
              hint={t("packages.form.periodHint")}
              error={form.formState.errors.period_days?.message}
            >
              <Input
                id="package-period"
                inputMode="numeric"
                placeholder={t("packages.form.periodPlaceholder")}
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.period_days)}
                {...form.register("period_days")}
              />
            </FormField>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField
              label={t("packages.form.direction")}
              htmlFor="package-direction"
              error={form.formState.errors.direction?.message}
            >
              <Controller
                control={form.control}
                name="direction"
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={pending}
                  >
                    <SelectTrigger id="package-direction" className="w-full">
                      <SelectValue placeholder={t("packages.form.directionPlaceholder")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="both">{t("direction.both")}</SelectItem>
                      <SelectItem value="upload">{t("direction.upload")}</SelectItem>
                      <SelectItem value="download">
                        {t("direction.download")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
            </FormField>

            <FormField
              label={t("packages.form.ratio")}
              htmlFor="package-ratio"
              hint={t("packages.form.ratioHint")}
              error={form.formState.errors.node_ratio?.message}
            >
              <Input
                id="package-ratio"
                inputMode="decimal"
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.node_ratio)}
                {...form.register("node_ratio")}
              />
            </FormField>
          </div>

          <FormField
            label={t("packages.form.speedLimit")}
            htmlFor="package-speed-limit"
            hint={t("packages.form.speedLimitHint")}
            error={form.formState.errors.speed_limit_mbps?.message}
          >
            <div className="relative">
              <Input
                id="package-speed-limit"
                inputMode="decimal"
                autoComplete="off"
                placeholder={t("packages.form.speedLimitPlaceholder")}
                disabled={pending}
                aria-invalid={Boolean(
                  form.formState.errors.speed_limit_mbps,
                )}
                className="pr-14"
                {...form.register("speed_limit_mbps")}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground"
              >
                Mbps
              </span>
            </div>
          </FormField>

          <FormField
            label={t("packages.form.ruleTemplate")}
            htmlFor="package-rule-template"
            hint={t("packages.form.ruleTemplateHint")}
            error={form.formState.errors.rule_template_id?.message}
          >
            <Controller
              control={form.control}
              name="rule_template_id"
              render={({ field }) => (
                <RuleTemplateBindingField
                  id="package-rule-template"
                  value={field.value}
                  onChange={field.onChange}
                  templates={templates}
                  pending={ruleTemplates.isPending}
                  error={ruleTemplateError}
                  disabled={pending}
                  inheritLabel={t("packages.form.ruleTemplateInherit")}
                  loadingLabel={t("packages.form.ruleTemplateLoading")}
                  currentLabel={t("packages.form.ruleTemplateCurrent")}
                  ariaLabel={t("packages.form.ruleTemplate")}
                />
              )}
            />
          </FormField>

          <FormField
            label={t("packages.form.subscriptionTemplate")}
            htmlFor="package-subscription-template"
            hint={t("packages.form.subscriptionTemplateHint")}
            error={form.formState.errors.subscription_template_id?.message}
          >
            <Controller
              control={form.control}
              name="subscription_template_id"
              render={({ field }) => (
                <SubscriptionTemplateBindingField
                  id="package-subscription-template"
                  value={field.value}
                  onChange={field.onChange}
                  templates={subTemplates}
                  pending={subscriptionTemplates.isPending}
                  error={subscriptionTemplateError}
                  disabled={pending}
                  inheritLabel={t(
                    "packages.form.subscriptionTemplateInherit",
                  )}
                  loadingLabel={t(
                    "packages.form.subscriptionTemplateLoading",
                  )}
                  currentLabel={t(
                    "packages.form.subscriptionTemplateCurrent",
                  )}
                  ariaLabel={t("packages.form.subscriptionTemplate")}
                />
              )}
            />
          </FormField>

          <div className="border-t border-border pt-4">
            <FormField
              label={t("packages.form.scope")}
              hint={
                nodeScope === "selected"
                  ? t("packages.form.scopeSelectedHint")
                  : t("packages.form.scopeHint")
              }
              error={nodeScopeError}
            >
              <Controller
                control={form.control}
                name="node_scope"
                render={({ field }) => (
                  <PackageNodeScopeField
                    value={field.value}
                    disabled={pending}
                    onChange={(next) => {
                      field.onChange(next);
                      if (next !== "selected") {
                        form.clearErrors("node_ids");
                      }
                    }}
                    selectedIds={selectedNodeIds}
                    onSelectedChange={(ids) => {
                      form.setValue("node_ids", ids, {
                        shouldDirty: true,
                        shouldValidate: Boolean(
                          form.formState.errors.node_ids,
                        ),
                      });
                    }}
                  />
                )}
              />
            </FormField>
          </div>

          <div className="space-y-4 border-t border-border pt-4">
            <FormField
              label={t("packages.form.forwardLimit")}
              htmlFor="package-forward-limit"
              hint={t("packages.form.forwardLimitHint")}
              error={form.formState.errors.forward_limit?.message}
            >
              <Input
                id="package-forward-limit"
                inputMode="numeric"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.forward_limit)}
                className="font-mono tabular-nums"
                {...form.register("forward_limit")}
              />
            </FormField>

            <FormField
              label={t("packages.form.forwardServers")}
              hint={t("packages.form.forwardServersHint")}
            >
              <Controller
                control={form.control}
                name="forward_server_ids"
                render={({ field }) => (
                  <ServerMultiSelectField
                    value={field.value}
                    onChange={field.onChange}
                    disabled={pending}
                  />
                )}
              />
            </FormField>
          </div>

          <div className="space-y-4 border-t border-border pt-4">
            <FormField
              label={t("packages.form.chainLimit")}
              htmlFor="package-chain-limit"
              hint={t("packages.form.chainLimitHint")}
              error={form.formState.errors.chain_limit?.message}
            >
              <Input
                id="package-chain-limit"
                inputMode="numeric"
                autoComplete="off"
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.chain_limit)}
                className="font-mono tabular-nums"
                {...form.register("chain_limit")}
              />
            </FormField>

            <FormField
              label={t("packages.form.chainTemplates")}
              hint={t("packages.form.chainTemplatesHint")}
            >
              <Controller
                control={form.control}
                name="chain_template_ids"
                render={({ field }) => (
                  <ChainTemplateMultiSelectField
                    value={field.value}
                    onChange={field.onChange}
                    disabled={pending}
                  />
                )}
              />
            </FormField>
          </div>

          <div
            data-slot="package-store-section"
            className="space-y-4 border-t border-border pt-4"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium">
                  {t("packages.store.formSection")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("packages.store.formHint")}
                </p>
              </div>
              <Controller
                control={form.control}
                name="store_visible"
                render={({ field }) => (
                  <Switch
                    id="package-store-visible"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    disabled={pending}
                    aria-label={t("packages.store.visibleLabel")}
                  />
                )}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                label={t("packages.store.price")}
                htmlFor="package-store-price"
                required={form.watch("store_visible")}
                error={form.formState.errors.store_price_yuan?.message}
              >
                <Input
                  id="package-store-price"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={t("packages.store.pricePlaceholder")}
                  disabled={pending}
                  aria-invalid={Boolean(
                    form.formState.errors.store_price_yuan,
                  )}
                  className="font-mono tabular-nums"
                  {...form.register("store_price_yuan")}
                />
              </FormField>

              <FormField
                label={t("packages.store.sort")}
                htmlFor="package-store-sort"
                hint={t("packages.store.sortHint")}
                error={form.formState.errors.store_sort?.message}
              >
                <Input
                  id="package-store-sort"
                  inputMode="numeric"
                  autoComplete="off"
                  disabled={pending}
                  aria-invalid={Boolean(form.formState.errors.store_sort)}
                  className="font-mono tabular-nums"
                  {...form.register("store_sort")}
                />
              </FormField>
            </div>

            <FormField
              label={t("packages.store.note")}
              htmlFor="package-store-note"
              error={form.formState.errors.store_note?.message}
            >
              <Input
                id="package-store-note"
                autoComplete="off"
                placeholder={t("packages.store.notePlaceholder")}
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.store_note)}
                {...form.register("store_note")}
              />
            </FormField>
          </div>

          <FormRootError message={form.formState.errors.root?.message} />
        </form>

        <DialogFooter className="mx-0 mb-0 rounded-none border-border px-4 py-3 sm:px-6">
          <Button
            type="button"
            variant="outline"
            onClick={() => unsavedGuard.handleOpenChange(false)}
            disabled={pending}
          >
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="package-form" disabled={pending}>
            {pending ? <Loader2Icon className="animate-spin" /> : null}
            {pending
              ? t("common.saving")
              : editing
                ? t("packages.form.submitSave")
                : t("packages.form.submitCreate")}
          </Button>
        </DialogFooter>
      </DialogContent>
      <UnsavedChangesAlert
        open={unsavedGuard.confirmOpen}
        onOpenChange={unsavedGuard.setConfirmOpen}
        onDiscard={unsavedGuard.discard}
      />
    </Dialog>
  );
}
