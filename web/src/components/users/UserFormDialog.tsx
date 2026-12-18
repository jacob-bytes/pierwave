import { useEffect, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2Icon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";
import { FormField, FormRootError } from "@/components/FormField";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { RuleTemplateBindingField } from "@/components/rules/RuleTemplateBindingField";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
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
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { UpdateUserInput, UserView } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import {
  bytesToGbInput,
  formatBytes,
  parseGbInput,
} from "@/lib/format";
import { ruleTemplateInputValue } from "@/lib/ruleBindings";
import { SubscriptionTemplateBindingField } from "@/components/subscriptions/SubscriptionTemplateBindingField";
import {
  useBindUserPackageForCreate,
  useCreateUser,
  useMe,
  usePackages,
  useRuleTemplates,
  useSubscriptionTemplates,
  useUpdateUser,
} from "@/lib/queries";
import { ruleTemplateErrorText } from "@/lib/ruleTemplates";
import { subscriptionTemplateInputValue } from "@/lib/subscriptionTemplates";
import {
  UserCreatedBindFailedError,
  createUserWithOptionalPackage,
} from "@/lib/userCreateFlow";
import {
  userFormSchema,
  type UserFormMode,
  type UserFormValues,
} from "@/lib/schemas";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { t, useI18n } from "@/i18n";

/** Radix Select 不接受空字符串 value：「不绑定套餐」用哨兵值。 */
const PACKAGE_NONE = "__none__";

interface UserFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: UserFormMode;
  user?: UserView;
}

export function UserFormDialog({
  open,
  onOpenChange,
  mode,
  user,
}: UserFormDialogProps) {
  const { t: translate } = useI18n();
  const me = useMe();
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const bindPackage = useBindUserPackageForCreate();
  const packages = usePackages();
  const packageList = packages.data ?? [];
  const [bindFailure, setBindFailure] = useState<string | null>(null);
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
      ? errorText(subscriptionTemplates.error, t("subscriptionTemplates.loadError"))
      : null;
  const pending =
    mode === "create"
      ? createUser.isPending || bindPackage.isPending
      : updateUser.isPending;
  const isSelf = mode === "edit" && Boolean(user) && user?.id === me.data?.id;

  const schema = useMemo(() => userFormSchema(translate, mode), [translate, mode]);
  const form = useForm<UserFormValues>({
    resolver: zodResolver(schema),
    defaultValues:
      mode === "edit" && user
        ? {
            username: user.username,
            password: "",
            role: user.role,
            quota_gb: bytesToGbInput(user.quota_bytes),
            package_id: "",
            rule_template_id: user.rule_template_id ?? "",
            subscription_template_id: user.subscription_template_id ?? "",
          }
        : {
            username: "",
            password: "",
            role: "user",
            quota_gb: "",
            package_id: "",
            rule_template_id: "",
            subscription_template_id: "",
          },
  });

  // 切换语言后重新校验，让已显示的错误跟着换语言。
  useEffect(() => {
    if (form.formState.isSubmitted) void form.trigger();
  }, [translate, form]);

  const onSubmit = form.handleSubmit(async (values) => {
    form.clearErrors("root");
    try {
      const quotaBytes = parseGbInput(values.quota_gb);
      // 空选项 → 显式 null（回落到套餐 / 全局默认），而不是省略字段。
      const ruleTemplateId = ruleTemplateInputValue(values.rule_template_id);
      // 空选项 → 显式 null（跟随套餐 / 内置分组），而不是省略字段。
      const subscriptionTemplateId = subscriptionTemplateInputValue(
        values.subscription_template_id,
      );

      if (mode === "create") {
        const result = await createUserWithOptionalPackage({
          packageId: values.package_id,
          create: () =>
            createUser.mutateAsync({
              username: values.username,
              password: values.password,
              role: values.role,
              quota_bytes: quotaBytes,
              rule_template_id: ruleTemplateId,
              subscription_template_id: subscriptionTemplateId,
            }),
          bind: (userId, packageId) =>
            bindPackage.mutateAsync({
              userId,
              input: { package_id: packageId },
            }),
        });
        toast.success(
          result.bound
            ? t("users.form.createdBound", { name: values.username })
            : t("users.form.created", { name: values.username }),
        );
      } else if (user) {
        const input: UpdateUserInput = {
          role: values.role,
          quota_bytes: quotaBytes,
          rule_template_id: ruleTemplateId,
          subscription_template_id: subscriptionTemplateId,
        };
        if (values.password) input.password = values.password;
        await updateUser.mutateAsync({ id: user.id, input });
        toast.success(t("users.form.updated"));
      }

      onOpenChange(false);
    } catch (error) {
      if (error instanceof UserCreatedBindFailedError) {
        // 用户已经建好：不能报「保存失败」让人重复创建，明确说清只差绑定。
        const reason = errorText(error.cause, t("users.form.error"));
        const message = t("users.form.createdButBindFailedDesc", {
          name: error.user.username,
          error: reason,
        });
        setBindFailure(message);
        toast.error(
          t("users.form.createdButBindFailedToast", {
            name: error.user.username,
            error: reason,
          }),
        );
        return;
      }
      if (isApplySavedFailureError(error)) {
        // 用户或套餐已经写入；应用失败的红框由全局 ApplyPendingNotice 展示，
        // 对话框必须关闭，避免再点一次「创建」重复建号。
        onOpenChange(false);
        return;
      }
      const message = errorText(error, t("users.form.error"));
      form.setError("root", { message });
      toast.error(message);
    }
  });

  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty: form.formState.isDirty,
    pending,
    onOpenChange,
  });

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? t("users.form.createTitle") : t("users.form.editTitle")}
          </DialogTitle>
          <DialogDescription>
            {mode === "create"
              ? t("users.form.createDesc")
              : t("users.form.editDesc")}
          </DialogDescription>
        </DialogHeader>

        {bindFailure ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertTitle>
              {t("users.form.createdButBindFailedTitle")}
            </AlertTitle>
            <AlertDescription>{bindFailure}</AlertDescription>
          </Alert>
        ) : (
          <form id="user-form" className="space-y-4" onSubmit={onSubmit}>
            <FormField
              label={t("users.form.username")}
              htmlFor="user-username"
              required
              error={form.formState.errors.username?.message}
            >
              <Input
                id="user-username"
                autoComplete="off"
                disabled={mode === "edit" || pending}
                aria-invalid={Boolean(form.formState.errors.username)}
                {...form.register("username")}
              />
            </FormField>

            <FormField
              label={t("users.form.password")}
              htmlFor="user-password"
              required={mode === "create"}
              hint={
                mode === "create"
                  ? t("users.form.passwordHintCreate")
                  : t("users.form.passwordHintEdit")
              }
              error={form.formState.errors.password?.message}
            >
              <PasswordInput
                id="user-password"
                autoComplete="new-password"
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.password)}
                {...form.register("password")}
              />
            </FormField>

            <FormField
              label={t("users.form.role")}
              htmlFor="user-role"
              error={form.formState.errors.role?.message}
              hint={
                isSelf ? t("users.form.roleSelfHint") : undefined
              }
            >
              <Controller
                control={form.control}
                name="role"
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={isSelf || pending}
                  >
                    <SelectTrigger
                      id="user-role"
                      className="w-full"
                      aria-invalid={Boolean(form.formState.errors.role)}
                    >
                      <SelectValue placeholder={t("users.form.rolePlaceholder")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="user">{t("roles.user")}</SelectItem>
                      <SelectItem value="admin">{t("roles.admin")}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
            </FormField>

            <FormField
              label={t("users.form.quota")}
              htmlFor="user-quota"
              hint={t("users.form.quotaHint")}
              error={form.formState.errors.quota_gb?.message}
            >
              <Input
                id="user-quota"
                inputMode="decimal"
                placeholder={t("users.form.quotaPlaceholder")}
                disabled={pending}
                aria-invalid={Boolean(form.formState.errors.quota_gb)}
                {...form.register("quota_gb")}
              />
            </FormField>

            {mode === "create" ? (
              <div className="space-y-2">
                <Label htmlFor="user-package">{t("users.form.package")}</Label>
                {packages.isPending ? (
                  <Select disabled>
                    <SelectTrigger id="user-package" className="w-full">
                      <SelectValue
                        placeholder={t("users.form.packageLoading")}
                      />
                    </SelectTrigger>
                  </Select>
                ) : packages.isError ? (
                  <p className="text-xs text-destructive">
                    {t("users.form.packageLoadError")}
                  </p>
                ) : packageList.length === 0 ? (
                  <p
                    data-slot="user-package-empty"
                    className="text-xs text-muted-foreground"
                  >
                    {t("users.form.noPackages")}
                  </p>
                ) : (
                  <Controller
                    control={form.control}
                    name="package_id"
                    render={({ field }) => (
                      <Select
                        value={field.value || PACKAGE_NONE}
                        onValueChange={(value) =>
                          field.onChange(value === PACKAGE_NONE ? "" : value)
                        }
                        disabled={pending}
                      >
                        <SelectTrigger id="user-package" className="w-full">
                          <SelectValue
                            placeholder={t("users.form.packagePlaceholder")}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={PACKAGE_NONE}>
                            {t("users.form.packageNone")}
                          </SelectItem>
                          {packageList.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.name} · {formatBytes(item.quota_bytes)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                )}
              </div>
            ) : null}

            <FormField
              label={t("users.form.ruleTemplate")}
              htmlFor="user-rule-template"
              hint={t("users.form.ruleTemplateHint")}
              error={form.formState.errors.rule_template_id?.message}
            >
              <Controller
                control={form.control}
                name="rule_template_id"
                render={({ field }) => (
                  <RuleTemplateBindingField
                    id="user-rule-template"
                    value={field.value}
                    onChange={field.onChange}
                    templates={templates}
                    pending={ruleTemplates.isPending}
                    error={ruleTemplateError}
                    disabled={pending}
                    inheritLabel={t("users.form.ruleTemplateInherit")}
                    loadingLabel={t("users.form.ruleTemplateLoading")}
                    currentLabel={t("users.form.ruleTemplateCurrent")}
                    ariaLabel={t("users.form.ruleTemplate")}
                  />
                )}
              />
            </FormField>

            <FormField
              label={t("users.form.subscriptionTemplate")}
              htmlFor="user-subscription-template"
              hint={t("users.form.subscriptionTemplateHint")}
              error={form.formState.errors.subscription_template_id?.message}
            >
              <Controller
                control={form.control}
                name="subscription_template_id"
                render={({ field }) => (
                  <SubscriptionTemplateBindingField
                    id="user-subscription-template"
                    value={field.value}
                    onChange={field.onChange}
                    templates={subTemplates}
                    pending={subscriptionTemplates.isPending}
                    error={subscriptionTemplateError}
                    disabled={pending}
                    inheritLabel={t("users.form.subscriptionTemplateInherit")}
                    loadingLabel={t("users.form.subscriptionTemplateLoading")}
                    currentLabel={t("users.form.subscriptionTemplateCurrent")}
                    ariaLabel={t("users.form.subscriptionTemplate")}
                  />
                )}
              />
            </FormField>

            <FormRootError message={form.formState.errors.root?.message} />
          </form>
        )}

        <DialogFooter>
          {bindFailure ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => unsavedGuard.handleOpenChange(false)}
                disabled={pending}
              >
                {t("common.cancel")}
              </Button>
              <Button type="submit" form="user-form" disabled={pending}>
                {pending ? <Loader2Icon className="animate-spin" /> : null}
                {pending
                  ? mode === "create" && bindPackage.isPending
                    ? t("users.form.bindingPackage")
                    : t("common.saving")
                  : mode === "create"
                    ? t("users.form.submitCreate")
                    : t("users.form.submitSave")}
              </Button>
            </>
          )}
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
