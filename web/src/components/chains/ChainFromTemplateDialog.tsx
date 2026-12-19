import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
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
import type { ChainTemplate, CreateChainFromTemplateInput } from "@/lib/api";
import { matchTargetNode, nodeTargetValue } from "@/lib/chainTarget";
import { isTemplateUnsupported } from "@/lib/chainTemplateCreate";
import { errorText } from "@/lib/errors";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import {
  chainActualEntryPort,
  entryPortInputError,
  entryPortNotAdopted,
  entryPortNotAdoptedText,
  entryPortPayload,
  entryPortRangeLabel,
  hopCountLabel,
  templateChainName,
  templateEntryPortRange,
  templateHopCount,
  templatePath,
} from "@/lib/myChains";
import { useAllNodes, useCreateChain } from "@/lib/queries";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

/**
 * 管理员「从模板创建」：模板固定入口与中间跳，这里只填入口端口与目标。
 *
 * 旧主控不认识 `template_id`。提交失败后如果错误形状说明是能力缺失，
 * 就保留表单内容、把入口标记为不可用并提示「需要新版本主控」；端口冲突
 * 409 仍走普通错误提示，不误判。
 */
export function ChainFromTemplateDialog({
  open,
  onOpenChange,
  templates,
  loadingTemplates,
  templatesError,
  onUnsupported,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templates: ChainTemplate[];
  loadingTemplates: boolean;
  templatesError: string | null;
  onUnsupported: () => void;
}) {
  useI18n();
  const create = useCreateChain();
  const allNodes = useAllNodes();
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? "");
  const [entryPort, setEntryPort] = useState("");
  const [targetHost, setTargetHost] = useState("");
  const [targetPort, setTargetPort] = useState("");
  // 目标区：手动填写 / 从节点选择。与新建转发链一致，选中节点只回填
  // target_host + target_port；落库契约不变。
  const [targetMode, setTargetMode] = useState<"manual" | "node">("manual");
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const notified = useRef(false);
  const targetNodes = useMemo(
    () =>
      (allNodes.data ?? []).filter(
        (node) =>
          typeof node.server_address === "string" &&
          node.server_address.trim() !== "",
      ),
    [allNodes.data],
  );

  // 模板列表是异步加载的：打开对话框时可能还没到，到了以后默认选第一张。
  useEffect(() => {
    if (templates.length === 0) return;
    if (templates.some((item) => item.id === templateId)) return;
    setTemplateId(templates[0].id);
  }, [templateId, templates]);

  const template = templates.find((item) => item.id === templateId);
  const hops = templateHopCount(template);
  const portHint = entryPortRangeLabel(templateEntryPortRange(template));
  const pending = create.isPending;
  const blocked =
    unsupported || loadingTemplates || Boolean(templatesError) || !template;

  function handleTargetModeChange(next: "manual" | "node") {
    setTargetMode(next);
    if (next !== "node") return;
    const matched = matchTargetNode(targetHost, targetPort, targetNodes);
    if (matched) setSelectedNodeId(matched.id);
  }

  function handleTargetNodeSelect(nodeId: string) {
    const node = targetNodes.find((item) => item.id === nodeId);
    if (!node) return;
    const value = nodeTargetValue(node);
    setSelectedNodeId(nodeId);
    setTargetHost(value.target_host);
    setTargetPort(String(value.target_port));
    setError(null);
  }

  function markUnsupported() {
    setUnsupported(true);
    onUnsupported();
    const message = t("chains.templateCreate.needsNewMaster");
    setError(message);
    // 只 toast 一次：重复提交不会再刷屏。
    if (!notified.current) {
      notified.current = true;
      toast.error(message);
    }
  }

  function submit() {
    if (!template) {
      setError(t("chains.templateCreate.templateRequired"));
      return;
    }
    const portError = entryPortInputError(entryPort);
    if (portError) {
      setError(t("chains.templateCreate.entryPortRange"));
      return;
    }
    const host = targetHost.trim();
    if (!host) {
      setError(t("chains.templateCreate.targetRequired"));
      return;
    }
    const port = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(t("chains.templateCreate.portRange"));
      return;
    }

    setError(null);
    const requestedPort = entryPortPayload(entryPort);
    const input: CreateChainFromTemplateInput = {
      name: templateChainName(template.name, host, port),
      template_id: template.id,
      ...(requestedPort !== undefined ? { entry_port: requestedPort } : {}),
      target_host: host,
      target_port: port,
    };

    create.mutate(input, {
      onSuccess: (chain) => {
        // 旧主控会忽略 `entry_port` 并自行分配；响应里的实际端口才是事实。
        const notAdopted = entryPortNotAdopted(
          requestedPort,
          chainActualEntryPort(chain),
        );
        if (notAdopted !== null) {
          toast.warning(entryPortNotAdoptedText(notAdopted));
        } else {
          toast.success(
            t("chains.templateCreate.created", { name: chain.name }),
          );
        }
        onOpenChange(false);
      },
      onError: (submitError) => {
        if (isApplySavedFailureError(submitError)) {
          onOpenChange(false);
          return;
        }
        if (isTemplateUnsupported(submitError)) {
          markUnsupported();
          return;
        }
        const message = errorText(
          submitError,
          t("chains.templateCreate.error"),
        );
        setError(message);
        toast.error(message);
      },
    });
  }

  const dirty =
    templateId !== (templates[0]?.id ?? "") ||
    entryPort !== "" ||
    targetHost !== "" ||
    targetPort !== "";
  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty,
    pending,
    onOpenChange,
  });

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      {/*
        640px 固定宽度：服务器序列 / 端口范围要放得下，但不能再被内容撑开。
        `overflow-hidden` + 每一行 `min-w-0` 是一对：grid 子项的自动最小尺寸
        默认是 auto，单行不换行的长路径会把轨道顶宽，下拉触发器 / 页脚按钮
        跟着溢到弹窗外。
      */}
      <DialogContent className="sm:max-w-[640px] overflow-hidden">
        <DialogHeader className="min-w-0">
          <DialogTitle>{t("chains.templateCreate.title")}</DialogTitle>
          <DialogDescription>
            {t("chains.templateCreate.desc")}
          </DialogDescription>
        </DialogHeader>

        <form
          id="chain-from-template-form"
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <FormField
            label={t("chains.templateCreate.template")}
            htmlFor="chain-from-template"
            error={
              templatesError
                ? t("chains.templateCreate.templateLoadError")
                : undefined
            }
            required
            className="min-w-0"
          >
            <Select
              value={templateId}
              onValueChange={setTemplateId}
              disabled={pending || loadingTemplates || Boolean(templatesError)}
            >
              <SelectTrigger
                id="chain-from-template"
                className="w-full min-w-0"
              >
                <SelectValue
                  placeholder={t("chains.templateCreate.templatePlaceholder")}
                />
              </SelectTrigger>
              {/* 窄屏下别让最长的模板名把下拉撑出视口。 */}
              <SelectContent className="max-w-[calc(100vw-2rem)]">
                {templates.map((item) => (
                  <SelectItem
                    key={item.id}
                    value={item.id}
                    className="[&>span:last-child]:min-w-0"
                  >
                    <span
                      className="min-w-0 flex-1 truncate"
                      title={item.name}
                    >
                      {item.name}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {template ? (
              <div className="mt-2 min-w-0 space-y-1 rounded-md border border-border bg-muted/20 px-2.5 py-2">
                <p className="type-micro font-medium text-muted-foreground">
                  {t("chains.templateCreate.sequence")}
                </p>
                {/*
                  路径最多两行：`truncate`（nowrap）会把整条路径的 min-content
                  抬成一行宽度，直接把弹窗撑破；`break-words` 让长名字也能断行。
                  完整路径仍在 `title` 里（悬停可看）。
                */}
                <p
                  data-slot="chain-path"
                  className="line-clamp-2 break-words font-mono text-xs text-foreground"
                  title={templatePath(template)}
                >
                  {templatePath(template)}
                </p>
                <p className="type-micro text-muted-foreground">
                  {hopCountLabel(hops)}
                </p>
              </div>
            ) : templatesError ? null : loadingTemplates ? (
              <p className="mt-2 type-micro text-muted-foreground">
                {t("chains.templateCreate.templateLoading")}
              </p>
            ) : (
              <p className="mt-2 type-micro text-muted-foreground">
                {t("chains.templateCreate.templateEmpty")}
              </p>
            )}
          </FormField>

          <FormField
            label={t("chains.templateCreate.entryPort")}
            htmlFor="chain-from-template-entry-port"
            hint={portHint ?? undefined}
            className="min-w-0"
          >
            <Input
              id="chain-from-template-entry-port"
              className="sm:max-w-40"
              value={entryPort}
              inputMode="numeric"
              autoComplete="off"
              disabled={pending}
              placeholder={t("chains.templateCreate.entryPortPlaceholder")}
              onChange={(event) => setEntryPort(event.target.value)}
            />
          </FormField>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">
                {t("chains.form.target")}
              </span>
              <div
                role="group"
                aria-label={t("chains.form.targetModeAria")}
                className="inline-flex items-center gap-0.5 rounded-md border border-border bg-background/60 p-0.5"
              >
                <Button
                  type="button"
                  size="xs"
                  variant={targetMode === "manual" ? "secondary" : "ghost"}
                  aria-pressed={targetMode === "manual"}
                  disabled={pending}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => handleTargetModeChange("manual")}
                  className="h-6 rounded-sm px-2 type-micro"
                >
                  {t("chains.form.targetModeManual")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={targetMode === "node" ? "secondary" : "ghost"}
                  aria-pressed={targetMode === "node"}
                  disabled={pending}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => handleTargetModeChange("node")}
                  className="h-6 rounded-sm px-2 type-micro"
                >
                  {t("chains.form.targetModeNode")}
                </Button>
              </div>
            </div>

            {targetMode === "node" ? (
              <Select
                value={selectedNodeId}
                onValueChange={handleTargetNodeSelect}
                disabled={pending || allNodes.isPending}
              >
                <SelectTrigger
                  className="h-8 w-full"
                  aria-label={t("chains.form.targetNodeAria")}
                >
                  <SelectValue
                    placeholder={t("chains.form.targetNodePlaceholder")}
                  />
                </SelectTrigger>
                <SelectContent className="max-w-[min(90vw,36rem)]">
                  {targetNodes.map((node) => {
                    const label = `${node.name ?? ""} · ${node.server_name ?? ""}:${node.port}`;
                    return (
                      <SelectItem key={node.id} value={node.id} title={label}>
                        <span className="truncate">{label}</span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            ) : null}

            <div className="grid min-w-0 gap-4 sm:grid-cols-[1fr_7rem]">
            <FormField
              label={t("chains.templateCreate.targetHost")}
              htmlFor="chain-from-template-target-host"
              required
              className="min-w-0"
            >
              <Input
                id="chain-from-template-target-host"
                value={targetHost}
                autoComplete="off"
                disabled={pending}
                readOnly={targetMode === "node"}
                aria-readonly={targetMode === "node"}
                placeholder={t("chains.templateCreate.targetHostPlaceholder")}
                onChange={(event) => {
                  if (selectedNodeId) setSelectedNodeId("");
                                setTargetHost(event.target.value);
                }}
                className={cn(
                  "font-mono",
                  targetMode === "node" &&
                    "bg-muted/40 text-muted-foreground",
                )}
              />
            </FormField>
            <FormField
              label={t("chains.templateCreate.targetPort")}
              htmlFor="chain-from-template-target-port"
              required
              className="min-w-0"
            >
              <Input
                id="chain-from-template-target-port"
                value={targetPort}
                inputMode="numeric"
                autoComplete="off"
                disabled={pending}
                readOnly={targetMode === "node"}
                aria-readonly={targetMode === "node"}
                placeholder="443"
                onChange={(event) => {
                  if (selectedNodeId) setSelectedNodeId("");
                                setTargetPort(event.target.value);
                }}
                className={cn(
                  "font-mono tabular-nums",
                  targetMode === "node" &&
                    "bg-muted/40 text-muted-foreground",
                )}
              />
            </FormField>
            </div>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs break-words text-destructive"
            >
              {error}
            </p>
          ) : null}
        </form>

        {/* 按钮永远留在弹窗内：页脚也是 grid 子项，`min-w-0` 才能跟着弹窗收。 */}
        <DialogFooter className="min-w-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => unsavedGuard.handleOpenChange(false)}
            disabled={pending}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            form="chain-from-template-form"
            disabled={pending || blocked}
          >
            {pending ? <Loader2Icon className="animate-spin" /> : null}
            {pending
              ? t("common.saving")
              : t("chains.templateCreate.submit")}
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
