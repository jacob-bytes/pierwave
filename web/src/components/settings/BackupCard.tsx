import { useRef, useState } from "react";
import type { ChangeEvent } from "react";
import {
  CheckCircle2Icon,
  DatabaseBackupIcon,
  DownloadIcon,
  Loader2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ListError } from "@/components/common";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  SettingsGroup,
  SETTINGS_FULL_ROW,
} from "@/components/settings/SettingsGroup";
import { RestorePreviewNotice } from "@/components/settings/RestorePreviewNotice";
import {
  api,
  ApiError,
  type BackupPending,
  type RestoreBackupResponse,
} from "@/lib/api";
import {
  BACKUP_ACCEPT,
  BACKUP_MAX_BYTES,
  backupExportLimitBytes,
  exportTooLargeLimitBytes,
  isBackupExportBlocked,
  isExportTooLarge,
  restoreErrorAction,
  validateBackupFile,
  type BackupFileProblem,
} from "@/lib/backup";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import {
  emptyRestorePreview,
  restorePreviewFromResponse,
  type RestorePreview,
} from "@/lib/restoreDiff";
import {
  useBackupInfo,
  useCancelRestore,
  useRestoreBackup,
  useSettings,
  useUpdateSettings,
} from "@/lib/queries";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { pickBilingual } from "@/lib/updates";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

/** 备份接口与后端并行开发：404/403/413 给中文说明，不写 mock 数据。 */
function backupErrorText(
  error: unknown,
  fallback: string,
  /** `/backup/info` 给的上限；错误参数缺失时用它显示可读单位。 */
  exportLimitBytes: number = BACKUP_MAX_BYTES,
): string {
  if (error instanceof ApiError) {
    if (isExportTooLarge(error)) {
      return t("settings.backup.exportTooLargeError", {
        size: formatBytes(exportTooLargeLimitBytes(error) ?? exportLimitBytes),
      });
    }
    // 落位后同步目录失败：恢复没有完成，不能只显示「上传失败」。
    if (error.code === "backup.restore_sync_failed") {
      return t("settings.backup.restoreSyncFailed");
    }
    if (error.status === 404) {
      return t("settings.backup.notReady404");
    }
    if (error.status === 403) {
      return t("settings.backup.forbidden");
    }
    if (error.status === 413) {
      return t("settings.backup.tooLarge", {
        size: formatBytes(exportLimitBytes),
      });
    }
  }
  return errorText(error, fallback);
}

function fileProblemText(
  problem: BackupFileProblem,
  limitBytes: number = BACKUP_MAX_BYTES,
): string {
  if (problem === "tooLarge") {
    return t("settings.backup.tooLarge", {
      size: formatBytes(limitBytes),
    });
  }
  if (problem === "empty") return t("settings.backup.emptyFile");
  return t("settings.backup.unsupportedFile");
}

function BackupSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-4 w-20" />
        </div>
        <Skeleton className="h-7 w-28" />
      </div>
      <Skeleton className="h-px w-full" />
      <div className="space-y-2">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 w-64" />
        <Skeleton className="h-8 w-full max-w-md" />
      </div>
    </div>
  );
}

function PendingNotice({
  pending,
  warning,
}: {
  pending: BackupPending;
  /** force=true 时后端返回的双语提醒；null 表示正常恢复。 */
  warning: string | null;
}) {
  const { locale } = useI18n();

  return (
    <Alert className="border-warning/25 bg-warning/10 text-warning">
      <TriangleAlertIcon />
      <AlertTitle>{t("settings.backup.pendingTitle")}</AlertTitle>
      <AlertDescription className="text-warning/90">
        <span
          className="block"
          title={formatAbsoluteTime(pending.uploaded_at)}
        >
          {t("settings.backup.pendingDesc", {
            time: formatRelativeTime(pending.uploaded_at),
            size: formatBytes(pending.bytes, { unlimitedLabel: "—" }),
          })}
        </span>
        {warning ? (
          <span className="mt-1 block border-t border-warning/20 pt-1 text-xs">
            <span className="font-medium">
              {t("settings.backup.forceWarningLabel")}
            </span>{" "}
            {pickBilingual(warning, locale)}
          </span>
        ) : null}
        {pending.sha256 ? (
          <span
            data-slot="backup-pending-sha256"
            className="mt-1 block font-mono text-[11px] text-warning/80"
            title={pending.sha256}
          >
            {t("settings.backup.pendingDigest", {
              digest: pending.sha256.slice(0, 12),
            })}
          </span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * 上传区只在没有待恢复文件时挂载。
 *
 * 这样上传成功、或别的管理员安排了恢复后，选择/勾选状态随组件卸载一起丢弃，
 * 不需要用 effect 在 pending 出现时手动清空。
 */
function RestoreForm({
  onScheduled,
  uploadLimitBytes,
}: {
  /** 恢复已调度：把 warning 与「将回退的内容」一起交给父组件常驻展示。 */
  onScheduled: (result: RestoreBackupResponse) => void;
  /** 后端 `/backup/info` 的 `max_bytes`：显示与本地预检使用同一上限。 */
  uploadLimitBytes: number;
}) {
  const restoreBackup = useRestoreBackup();
  const inputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // 只有 key_mismatch 才会打开；正常情况下这条路径完全不存在。
  const [forceOpen, setForceOpen] = useState(false);
  const [forceConfirmed, setForceConfirmed] = useState(false);
  const [forceError, setForceError] = useState<string | null>(null);
  // 已有待恢复备份时后端返回 409，确认后才带 overwrite=true 重新提交。
  const [overwriteOpen, setOverwriteOpen] = useState(false);
  const [overwriteForce, setOverwriteForce] = useState(false);
  const [overwriteError, setOverwriteError] = useState<string | null>(null);

  const resetSelection = () => {
    setFile(null);
    setConfirmed(false);
    setFileError(null);
    setUploadError(null);
    setForceOpen(false);
    setForceConfirmed(false);
    setForceError(null);
    setOverwriteOpen(false);
    setOverwriteForce(false);
    setOverwriteError(null);
    if (inputRef.current) inputRef.current.value = "";
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.files?.[0] ?? null;
    setUploadError(null);
    setFileError(null);
    setForceOpen(false);
    setForceConfirmed(false);
    setForceError(null);
    setOverwriteOpen(false);
    setOverwriteForce(false);
    setOverwriteError(null);
    setConfirmed(false);

    if (!next) {
      setFile(null);
      return;
    }

    const problem = validateBackupFile(next, uploadLimitBytes);
    if (problem) {
      setFile(null);
      setFileError(fileProblemText(problem, uploadLimitBytes));
      // 允许用户修好后重新选同一个文件：清空 input 的值。
      event.target.value = "";
      return;
    }

    setFile(next);
  };

  const submitRestore = (force: boolean, overwrite = false) => {
    if (!file || restoreBackup.isPending) return;

    // 第二步预检：选文件后文件可能被替换，提交前再按后端上限挡一次。
    const problem = validateBackupFile(file, uploadLimitBytes);
    if (problem) {
      setFileError(fileProblemText(problem, uploadLimitBytes));
      return;
    }

    setFileError(null);
    setUploadError(null);
    setForceError(null);
    if (overwrite) setOverwriteError(null);
    restoreBackup.mutate(
      { file, force, overwrite },
      {
        onSuccess: (result) => {
          resetSelection();
          onScheduled(result);
          toast.success(t("settings.backup.uploadedToast"));
        },
        onError: (error) => {
          const action = restoreErrorAction(error, { overwrite });
          // key_mismatch 不直接报错：先让管理员看清 force 的破坏性后果。
          if (action === "force") {
            setOverwriteOpen(false);
            setOverwriteError(null);
            setForceOpen(true);
            setForceConfirmed(false);
            setForceError(null);
            return;
          }
          // 已有待恢复备份：弹覆盖确认；文件选择与勾选保持不动，不自动重试。
          if (action === "overwrite") {
            setForceOpen(false);
            setForceConfirmed(false);
            setForceError(null);
            setOverwriteForce(force);
            setOverwriteError(null);
            setOverwriteOpen(true);
            return;
          }
          const message = backupErrorText(
            error,
            force
              ? t("settings.backup.forceError")
              : t("settings.backup.uploadError"),
            uploadLimitBytes,
          );
          if (overwrite) {
            setOverwriteError(message);
          } else if (force) {
            setForceError(message);
          } else {
            setUploadError(message);
          }
        },
      },
    );
  };

  const handleUpload = () => {
    if (!file || !confirmed || restoreBackup.isPending) return;
    submitRestore(false);
  };

  const handleForceRestore = () => {
    if (!file || !forceConfirmed || restoreBackup.isPending) return;
    submitRestore(true);
  };

  const handleOverwriteRestore = () => {
    if (!file || restoreBackup.isPending) return;
    // 记住触发 409 时是否已确认 force，覆盖重试时保持同一组参数。
    submitRestore(overwriteForce, true);
  };

  const uploadDisabled = !file || !confirmed || restoreBackup.isPending;

  return (
    <>
      {/* 文件选择是整行：文件名可能很长，半列会截断到看不清选的是哪个文件。 */}
      <div className={cn(SETTINGS_FULL_ROW, "space-y-2")}>
        <Label htmlFor="settings-backup-file">
          {t("settings.backup.chooseFile")}
        </Label>
        <Input
          id="settings-backup-file"
          ref={inputRef}
          type="file"
          accept={BACKUP_ACCEPT}
          disabled={restoreBackup.isPending}
          aria-invalid={Boolean(fileError)}
          aria-describedby="settings-backup-file-hint"
          className="max-w-md cursor-pointer file:mr-2 file:rounded-md file:bg-muted file:px-2 file:py-1 file:text-xs"
          onChange={handleFileChange}
        />
        <p
          id="settings-backup-file-hint"
          className="text-xs text-muted-foreground"
        >
          {t("settings.backup.chooseHint", {
            size: formatBytes(uploadLimitBytes),
          })}
        </p>
      </div>

      {file ? (
        <div
          className={cn(
            SETTINGS_FULL_ROW,
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2",
          )}
        >
          <p className="min-w-0 truncate text-xs font-medium">
            {t("settings.backup.selectedFile", {
              name: file.name,
              size: formatBytes(file.size),
            })}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={resetSelection}
            disabled={restoreBackup.isPending}
          >
            <XIcon />
            {t("settings.backup.clearFile")}
          </Button>
        </div>
      ) : null}

      {fileError ? (
        <p
          className={cn(SETTINGS_FULL_ROW, "text-xs text-destructive")}
          role="alert"
        >
          {fileError}
        </p>
      ) : null}

      <div
        className={cn(
          SETTINGS_FULL_ROW,
          "flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3",
        )}
      >
        <Checkbox
          id="settings-backup-confirm"
          className="mt-0.5"
          checked={confirmed}
          disabled={restoreBackup.isPending}
          onCheckedChange={(checked) => setConfirmed(checked === true)}
        />
        <div className="space-y-1">
          <Label
            htmlFor="settings-backup-confirm"
            className="block cursor-pointer text-xs leading-relaxed font-normal text-destructive"
          >
            {t("settings.backup.confirmLabel")}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t("settings.backup.confirmHint")}
          </p>
          <div className="space-y-1 text-xs leading-relaxed text-destructive/90">
            <p className="font-medium">
              {t("settings.backup.confirmListLabel")}
            </p>
            <ul className="list-disc space-y-0.5 pl-4">
              <li>{t("settings.backup.confirmPasswords")}</li>
              <li>{t("settings.backup.confirmTokens")}</li>
              <li>{t("settings.backup.confirmSessions")}</li>
            </ul>
          </div>
        </div>
      </div>

      {uploadError ? (
        <Alert
          variant="destructive"
          className={cn(
            SETTINGS_FULL_ROW,
            "border-destructive/25 bg-destructive/10",
          )}
        >
          <TriangleAlertIcon />
          <AlertDescription>{uploadError}</AlertDescription>
        </Alert>
      ) : null}

      {/* 上传是破坏性操作：自己一行、靠左；下载在另一张卡里，不与它并排。 */}
      <div className={cn(SETTINGS_FULL_ROW, "flex flex-wrap items-center gap-3")}>
        <Button
          type="button"
          variant="destructive"
          onClick={handleUpload}
          disabled={uploadDisabled}
        >
          {restoreBackup.isPending ? (
            <Loader2Icon className="animate-spin" />
          ) : (
            <UploadIcon />
          )}
          {restoreBackup.isPending
            ? t("settings.backup.uploading")
            : t("settings.backup.upload")}
        </Button>
      </div>

      {/*
       * 只有后端返回 backup.key_mismatch 才打开。
       * force 会删除备份中解不开的秘密并让旧订阅链接失效，必须逐条写清后果。
       */}
      <AlertDialog
        open={forceOpen}
        onOpenChange={(next) => {
          if (!next && restoreBackup.isPending) return;
          if (!next) {
            setForceOpen(false);
            setForceConfirmed(false);
            setForceError(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlertIcon className="size-5" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {t("settings.backup.forceTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.backup.forceDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <ul className="space-y-1.5 text-sm text-muted-foreground">
            <li className="flex gap-2">
              <span aria-hidden="true">•</span>
              <span>{t("settings.backup.forceSecretConsequence")}</span>
            </li>
            <li className="flex gap-2">
              <span aria-hidden="true">•</span>
              <span>{t("settings.backup.forceHmacConsequence")}</span>
            </li>
            <li className="flex gap-2 font-medium text-destructive">
              <span aria-hidden="true">•</span>
              <span>{t("settings.backup.forceLinksConsequence")}</span>
            </li>
          </ul>

          {forceError ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>{t("settings.backup.forceError")}</AlertTitle>
              <AlertDescription>{forceError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3">
            <Checkbox
              id="settings-backup-force-confirm"
              className="mt-0.5"
              checked={forceConfirmed}
              disabled={restoreBackup.isPending}
              onCheckedChange={(checked) =>
                setForceConfirmed(checked === true)
              }
            />
            <Label
              htmlFor="settings-backup-force-confirm"
              className="block cursor-pointer text-xs leading-relaxed font-normal text-destructive"
            >
              {t("settings.backup.forceConfirmLabel")}
            </Label>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoreBackup.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!forceConfirmed || restoreBackup.isPending}
              onClick={(event) => {
                event.preventDefault();
                handleForceRestore();
              }}
            >
              {restoreBackup.isPending ? (
                <Loader2Icon className="animate-spin" />
              ) : null}
              {restoreBackup.isPending
                ? t("settings.backup.forceActionPending")
                : t("settings.backup.forceAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/*
       * 后端 4A 起：已存在待恢复备份时默认 409 `backup.restore_pending_exists`。
       * 只有管理员在这里确认覆盖，才会带 `overwrite=true` 重新提交一次；
       * 取消直接关闭，不清空已选文件，也不自动重试。
       */}
      <AlertDialog
        open={overwriteOpen}
        onOpenChange={(next) => {
          if (!next && restoreBackup.isPending) return;
          if (!next) {
            setOverwriteOpen(false);
            setOverwriteError(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlertIcon className="size-5" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {t("settings.backup.overwriteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.backup.overwriteDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {overwriteError ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>
                {t("settings.backup.overwriteError")}
              </AlertTitle>
              <AlertDescription>{overwriteError}</AlertDescription>
            </Alert>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoreBackup.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={restoreBackup.isPending}
              onClick={(event) => {
                event.preventDefault();
                handleOverwriteRestore();
              }}
            >
              {restoreBackup.isPending ? (
                <Loader2Icon className="animate-spin" />
              ) : null}
              {restoreBackup.isPending
                ? t("settings.backup.overwriteActionPending")
                : t("settings.backup.overwriteAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * P7：备份与恢复，见 docs/PLAN.md「P7：备份与恢复」。
 *
 * 下载先读成 Blob，超限时能把 `backup.export_too_large` 显示成可读提示；
 * 恢复必须把文件作为原始字节 POST，不能套 FormData。上传前在本地挡掉
 * 错误扩展名、空文件与超过 `/backup/info` 报告的上限。
 *
 * 与其它 tab 同一套结构：每个分组一张独立卡片（数据库大小与下载 / 恢复数据），
 * 破坏性按钮不与下载并排。
 */
export function BackupCard() {
  useI18n();
  const info = useBackupInfo();
  const cancelRestore = useCancelRestore();
  // 加密开关与主设置共用缓存；开关本身不再单独占一张卡。
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const encryptionEnabled = settings.data?.backup_encrypt ?? true;

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  // force 恢复返回的 warning：只属于当前待恢复文件，取消或重新上传后清空。
  const [forceWarning, setForceWarning] = useState<string | null>(null);
  // 恢复调度响应里的「将回退的设置 / 需要刷新 token 的服务器」。
  // 只来自本次响应：刷新页面后 info 里没有这些字段，就不显示额外区块。
  const [restorePreview, setRestorePreview] = useState<RestorePreview>(() =>
    emptyRestorePreview(),
  );
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const pending = info.data?.pending ?? null;
  // 超限时导出按钮必须真的不可点，而不是点了才由后端报错。
  const exportBlocked = isBackupExportBlocked(info.data);
  const exportLimitBytes = backupExportLimitBytes(info.data);

  const handleEncryptionChange = (next: boolean) => {
    updateSettings.mutate(
      { backup_encrypt: next },
      {
        onSuccess: () => toast.success(t("settings.backup.encrypt.saved")),
        onError: (error) =>
          toast.error(
            errorText(error, t("settings.backup.encrypt.saveError")),
          ),
      },
    );
  };

  /**
   * 导出成功后再触发浏览器下载；失败时把 `backup.export_too_large` 变成
   * 带可读上限的提示（info 可能滞后，上限优先取错误参数里的权威值）。
   */
  const handleDownload = async () => {
    if (exportBlocked || downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const { blob, filename } = await api.backup.download();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename ?? "pierwave-backup";
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Safari/Firefox 需要等 click 处理完再回收。
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    } catch (error) {
      const message = backupErrorText(
        error,
        t("settings.backup.downloadError"),
        exportLimitBytes,
      );
      setDownloadError(message);
      toast.error(message);
    } finally {
      setDownloading(false);
    }
  };

  const handleRestoreScheduled = (result: RestoreBackupResponse) => {
    setForceWarning(result.warning ?? null);
    setRestorePreview(restorePreviewFromResponse(result));
  };

  const handleCancelRestore = () => {
    setCancelError(null);
    cancelRestore.mutate(undefined, {
      onSuccess: () => {
        setCancelOpen(false);
        setForceWarning(null);
        setRestorePreview(emptyRestorePreview());
        toast.success(t("settings.backup.cancelRestoreSuccess"));
      },
      onError: (error) => {
        setCancelError(
          backupErrorText(error, t("settings.backup.cancelRestoreError")),
        );
      },
    });
  };

  if (info.isPending) {
    return (
      <Card>
        <CardContent>
          <BackupSkeleton />
        </CardContent>
      </Card>
    );
  }

  if (info.isError) {
    return (
      <Card>
        <CardContent>
          <ListError
            title={t("settings.backup.loadFailed")}
            message={backupErrorText(info.error, t("settings.backup.loadError"))}
            retrying={info.isFetching}
            onRetry={() => void info.refetch()}
          />
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* 当前库大小与下载并排：同一张卡的两栏。 */}
      <SettingsGroup
        icon={DatabaseBackupIcon}
        title={t("settings.backup.sizeLabel")}
        description={t("settings.backup.sizeHint")}
      >
        <div className="space-y-1">
          <p className="text-sm font-medium tabular-nums">
            {formatBytes(info.data.db_bytes, { unlimitedLabel: "—" })}
          </p>
        </div>

        <div className="space-y-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleDownload()}
            disabled={exportBlocked || downloading}
          >
            {downloading ? (
              <Loader2Icon className="animate-spin" />
            ) : (
              <DownloadIcon />
            )}
            {downloading
              ? t("settings.backup.downloading")
              : t("settings.backup.download")}
          </Button>
          <p className="text-xs text-muted-foreground">
            {t("settings.backup.downloadHint")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("settings.backup.encrypt.exportHint")}
          </p>
          <p
            data-slot="backup-secret-key-notice"
            className="rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning"
          >
            {t("settings.backup.encrypt.keyNotice")}
          </p>
        </div>

        {/* 加密开关并入「当前数据库大小」卡：关闭时把明文风险留在旁边。 */}
        <div
          className={cn(
            SETTINGS_FULL_ROW,
            "space-y-2 border-t border-border pt-4",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Label
              htmlFor="settings-backup-encrypt"
              className="cursor-pointer"
            >
              {t("settings.backup.encrypt.label")}
            </Label>
            <Switch
              id="settings-backup-encrypt"
              checked={encryptionEnabled}
              disabled={
                updateSettings.isPending ||
                settings.isPending ||
                settings.isError
              }
              onCheckedChange={handleEncryptionChange}
            />
          </div>
          {encryptionEnabled ? null : (
            <p className="text-xs leading-relaxed text-destructive">
              {t("settings.backup.encrypt.offWarning")}
            </p>
          )}
          {settings.isError ? (
            <p
              className="text-xs leading-relaxed text-destructive"
              role="alert"
            >
              {errorText(
                settings.error,
                t("settings.backup.encrypt.loadError"),
              )}
            </p>
          ) : null}
        </div>

        {exportBlocked ? (
          <div
            className={cn(
              SETTINGS_FULL_ROW,
              "flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning",
            )}
          >
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            <p>
              {t("settings.backup.exportBlocked", {
                size: formatBytes(exportLimitBytes),
              })}
            </p>
          </div>
        ) : null}

        {downloadError ? (
          <p
            className={cn(SETTINGS_FULL_ROW, "text-xs text-destructive")}
            role="alert"
          >
            {downloadError}
          </p>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        icon={UploadIcon}
        title={t("settings.backup.restoreTitle")}
        description={t("settings.backup.restoreDesc")}
      >
        {pending ? (
          <>
            <div className={SETTINGS_FULL_ROW}>
              <PendingNotice pending={pending} warning={forceWarning} />
            </div>
            <div
              className={cn(
                SETTINGS_FULL_ROW,
                "space-y-3 rounded-lg border border-primary/25 bg-primary/10 p-3",
              )}
            >
              <div className="flex items-start gap-2">
                <CheckCircle2Icon className="mt-0.5 size-4 text-primary" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-primary">
                    {t("settings.backup.uploadSuccessTitle")}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("settings.backup.uploadSuccessDesc")}
                  </p>
                  <p
                    className="mt-1 text-xs text-muted-foreground"
                    title={formatAbsoluteTime(pending.uploaded_at)}
                  >
                    {t("settings.backup.pendingDesc", {
                      time: formatRelativeTime(pending.uploaded_at),
                      size: formatBytes(pending.bytes, {
                        unlimitedLabel: "—",
                      }),
                    })}
                  </p>
                </div>
              </div>
              <RestorePreviewNotice preview={restorePreview} />
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setCancelError(null);
                    setCancelOpen(true);
                  }}
                >
                  <Undo2Icon />
                  {t("settings.backup.cancelRestore")}
                </Button>
              </div>
            </div>
          </>
        ) : (
          <RestoreForm
            onScheduled={handleRestoreScheduled}
            uploadLimitBytes={exportLimitBytes}
          />
        )}
      </SettingsGroup>

      <AlertDialog
        open={cancelOpen}
        onOpenChange={(next) => {
          if (!next && cancelRestore.isPending) return;
          if (!next) setCancelError(null);
          setCancelOpen(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <TriangleAlertIcon className="size-5" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {t("settings.backup.cancelRestoreTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.backup.cancelRestoreDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {cancelError ? (
            <Alert variant="destructive">
              <TriangleAlertIcon />
              <AlertTitle>
                {t("settings.backup.cancelRestoreError")}
              </AlertTitle>
              <AlertDescription>{cancelError}</AlertDescription>
            </Alert>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelRestore.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={cancelRestore.isPending}
              onClick={(event) => {
                event.preventDefault();
                handleCancelRestore();
              }}
            >
              {cancelRestore.isPending ? (
                <Loader2Icon className="animate-spin" />
              ) : null}
              {t("settings.backup.cancelRestoreAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
