import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { MeNodeTargetPicker } from "@/components/me/MeNodeTargetPicker";
import { StatusDot } from "@/components/me/StatusDot";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ChainTemplate, MeNode } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import { nodeTargetValues } from "@/lib/meNodeTarget";
import { chainTemplateStatus } from "@/lib/serverStatusDot";
import {
  chainActualEntryPort,
  entryPortInputError,
  entryPortNotAdopted,
  entryPortNotAdoptedText,
  entryPortPayload,
  entryPortRangeLabel,
  hopCountLabel,
  templateEntryPortRange,
  templateHopCount,
  templatePath,
} from "@/lib/myChains";
import { useCreateMyChain } from "@/lib/queries";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { t, useI18n } from "@/i18n";

/**
 * 用户自助建链：选模板 + 可选入口端口 + 填目标。
 *
 * 入口端口留空 = 由后端按服务器端口策略分配（保持旧行为）；填了则随请求
 * 带上 `entry_port`，冲突由后端返回 409 `chain.entry_port_taken`。
 * 模板已经决定跳数 / 引擎 / 加密方式，这里不暴露任何链级配置。
 */
export function MyChainFormDialog({
  open,
  onOpenChange,
  templates,
  nodes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templates: ChainTemplate[];
  /** 当前套餐内的节点；「从我的节点选择」用它回填目标。 */
  nodes: MeNode[];
}) {
  useI18n();
  const create = useCreateMyChain();
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? "");
  const [entryPort, setEntryPort] = useState("");
  const [targetHost, setTargetHost] = useState("");
  const [targetPort, setTargetPort] = useState("");
  // 每个字段自己的错误：FormField 会把 id / aria-invalid / aria-describedby
  // 关联到控件；只留一条全局错误时，读屏回到字段听不到原因。
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<"template" | "entryPort" | "targetHost" | "targetPort", string>>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [initialSnapshot] = useState(() =>
    JSON.stringify({ templateId, entryPort, targetHost, targetPort }),
  );
  const dirty =
    JSON.stringify({ templateId, entryPort, targetHost, targetPort }) !==
    initialSnapshot;

  const template = templates.find((item) => item.id === templateId);
  const entryServer =
    template?.groups
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .at(0)
      ?.servers.at(0)?.name ?? "—";
  const hops = templateHopCount(template);
  const portRange = templateEntryPortRange(template);
  const portHint = entryPortRangeLabel(portRange);

  /**
   * 选中节点后写目标字段；选「手动填写」时清空这两个字段。
   *
   * 选择器显示值由字段反推：只对 `null` return 的话，当前值恰好等于某个
   * 节点地址 / 端口时会立刻弹回该节点，「手动填写」看起来没有反应。
   */
  function pickTargetNode(node: MeNode | null) {
    const values = node ? nodeTargetValues(node) : { host: "", port: "" };
    if (!values) return;
    setTargetHost(values.host);
    setTargetPort(values.port);
    setFieldErrors((current) => ({
      ...current,
      targetHost: undefined,
      targetPort: undefined,
    }));
  }

  /** 校验后把焦点送到第一个错误字段：键盘用户不用自己猜哪里错了。 */
  function focusFirstInvalid(
    errors: Partial<Record<"template" | "entryPort" | "targetHost" | "targetPort", string>>,
  ) {
    const id = errors.template
      ? "my-chain-template"
      : errors.entryPort
        ? "my-chain-entry-port"
        : errors.targetHost
          ? "my-chain-target-host"
          : "my-chain-target-port";
    window.requestAnimationFrame(() => {
      document.getElementById(id)?.focus();
    });
  }

  function submit() {
    const nextErrors: Partial<
      Record<"template" | "entryPort" | "targetHost" | "targetPort", string>
    > = {};
    if (!template) {
      nextErrors.template = t("me.chains.form.templateRequired");
    }
    const portError = entryPortInputError(entryPort);
    if (portError) nextErrors.entryPort = portError;
    const host = targetHost.trim();
    if (!host) nextErrors.targetHost = t("me.chains.form.targetRequired");
    const port = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      nextErrors.targetPort = t("me.chains.form.portRange");
    }
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setError(null);
      focusFirstInvalid(nextErrors);
      return;
    }
    setError(null);
    // 只有全部校验通过才会走到这里；显式守卫让类型收窄，也防未来新增字段漏检。
    if (!template) return;
    const requestedPort = entryPortPayload(entryPort);
    create.mutate(
      {
        template_id: template.id,
        ...(requestedPort !== undefined ? { entry_port: requestedPort } : {}),
        target_host: host,
        target_port: port,
      },
      {
        onSuccess: (chain) => {
          // 旧主控会忽略 `entry_port` 并自行分配；对不上时必须说清实际端口。
          const notAdopted = entryPortNotAdopted(
            requestedPort,
            chainActualEntryPort(chain),
          );
          if (notAdopted !== null) {
            toast.warning(entryPortNotAdoptedText(notAdopted));
          } else {
            toast.success(
              t("me.chains.created", {
                address: chain.entry_address ?? "—",
              }),
            );
          }
          onOpenChange(false);
        },
        onError: (submitError) => {
          if (isApplySavedFailureError(submitError)) {
            onOpenChange(false);
            return;
          }
          const message = errorText(
            submitError,
            t("me.chains.form.error"),
          );
          setError(message);
          toast.error(message);
        },
      },
    );
  }

  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty,
    pending: create.isPending,
    onOpenChange,
  });

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      {/*
        640px 固定宽度：模板路径 / 状态小字要放得下，但不能再被内容撑开。
        `overflow-hidden` + 每一行 `min-w-0` 是一对：grid 子项的自动最小尺寸
        默认是 auto，单行不换行的长路径会把轨道顶宽，页脚按钮跟着溢到弹窗外。
      */}
      <DialogContent className="sm:max-w-[640px] overflow-hidden">
        <DialogHeader className="min-w-0">
          <DialogTitle>{t("me.chains.form.title")}</DialogTitle>
          <DialogDescription>{t("me.chains.form.desc")}</DialogDescription>
        </DialogHeader>

        <form
          id="my-chain-form"
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <FormField
            label={t("me.chains.form.template")}
            htmlFor="my-chain-template"
            required
            error={fieldErrors.template}
            className="min-w-0"
          >
            <Select
              value={templateId}
              onValueChange={(value) => {
                setTemplateId(value);
                setFieldErrors((current) => ({
                  ...current,
                  template: undefined,
                }));
              }}
              disabled={create.isPending}
            >
              <SelectTrigger
                id="my-chain-template"
                className="w-full min-w-0"
                aria-required="true"
                aria-invalid={Boolean(fieldErrors.template)}
                aria-describedby={
                  fieldErrors.template ? "my-chain-template-error" : undefined
                }
              >
                <SelectValue
                  placeholder={t("me.chains.form.templatePlaceholder")}
                >
                  {template?.name}
                </SelectValue>
              </SelectTrigger>
              {/* 窄屏下别让最长的名字把下拉撑出视口。 */}
              <SelectContent className="max-w-[calc(100vw-2rem)]">
                {templates.map((item) => {
                  const status = chainTemplateStatus(item);
                  return (
                    <SelectItem
                      key={item.id}
                      value={item.id}
                      textValue={item.name}
                      title={t(status.titleKey, status.titleValues)}
                      className="[&>span:last-child]:min-w-0"
                    >
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <StatusDot
                          tone={status.tone}
                          label={t(status.labelKey)}
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {item.name}
                        </span>
                        {/*
                          右侧小字把「在线」说出来：390 触屏没有悬停，
                          只靠颜色会让色觉障碍用户读不到状态。
                        */}
                        <span
                          data-slot="status-summary"
                          className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
                        >
                          {t(
                            status.summaryKey ?? status.labelKey,
                            status.summaryValues,
                          )}
                        </span>
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
            {template ? (
              <div className="mt-2 min-w-0 space-y-1 text-xs text-muted-foreground">
                {/*
                  路径最多两行：`truncate`（nowrap）会把整条路径的 min-content
                  抬成一行宽度，直接把弹窗撑破；`break-words` 让长名字也能断行。
                  完整路径仍在 `title` 里（悬停可看）。
                */}
                <p
                  data-slot="chain-path"
                  className="line-clamp-2 break-words font-mono"
                  title={templatePath(template)}
                >
                  {templatePath(template)}
                </p>
                <p className="break-words">
                  {t("me.chains.form.entryServer", { server: entryServer })}
                  {" · "}
                  {hopCountLabel(hops)}
                </p>
              </div>
            ) : null}
          </FormField>

          <FormField
            label={t("me.chains.form.entryPort")}
            htmlFor="my-chain-entry-port"
            hint={portHint ?? undefined}
            error={fieldErrors.entryPort}
            className="min-w-0"
          >
            <Input
              id="my-chain-entry-port"
              className="sm:max-w-40"
              value={entryPort}
              inputMode="numeric"
              autoComplete="off"
              disabled={create.isPending}
              placeholder={t("me.chains.form.entryPortPlaceholder")}
              onChange={(event) => {
                setEntryPort(event.target.value);
                setFieldErrors((current) => ({ ...current, entryPort: undefined }));
              }}
            />
          </FormField>

          <MeNodeTargetPicker
            id="my-chain-target-node"
            nodes={nodes}
            host={targetHost}
            port={targetPort}
            onPick={pickTargetNode}
            disabled={create.isPending}
          />

          <div className="grid min-w-0 gap-4 sm:grid-cols-[1fr_7rem]">
            <FormField
              label={t("me.chains.form.targetHost")}
              htmlFor="my-chain-target-host"
              required
              error={fieldErrors.targetHost}
              className="min-w-0"
            >
              <Input
                id="my-chain-target-host"
                value={targetHost}
                autoComplete="off"
                disabled={create.isPending}
                placeholder={t("me.chains.form.targetHostPlaceholder")}
                onChange={(event) => {
                  setTargetHost(event.target.value);
                  setFieldErrors((current) => ({
                    ...current,
                    targetHost: undefined,
                  }));
                }}
              />
            </FormField>
            <FormField
              label={t("me.chains.form.targetPort")}
              htmlFor="my-chain-target-port"
              required
              error={fieldErrors.targetPort}
              className="min-w-0"
            >
              <Input
                id="my-chain-target-port"
                value={targetPort}
                inputMode="numeric"
                autoComplete="off"
                disabled={create.isPending}
                placeholder="443"
                onChange={(event) => {
                  setTargetPort(event.target.value);
                  setFieldErrors((current) => ({
                    ...current,
                    targetPort: undefined,
                  }));
                }}
              />
            </FormField>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs break-words text-destructive"
            >
              {error}
            </p>
          ) : null}
        </form>

        {/* 按钮永远留在弹窗内：页脚也是 grid 子项，`min-w-0` 才能让它跟着弹窗收。 */}
        <DialogFooter className="min-w-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => unsavedGuard.handleOpenChange(false)}
            disabled={create.isPending}
          >
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="my-chain-form" disabled={create.isPending}>
            {create.isPending ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            {create.isPending
              ? t("common.saving")
              : t("me.chains.form.submit")}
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
