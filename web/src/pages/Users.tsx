import {
  isApplySavedFailureError,
  useApplyPendingWatcher,
} from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  KeyRoundIcon,
  Link2Icon,
  MonitorSmartphoneIcon,
  MoreHorizontalIcon,
  PackageIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import {
  EmptyState,
  ListError,
  ListErrorRow,
  ListPagination,
  MobileDataCard,
  PageHeader,
  SkeletonCard,
  SkeletonTable,
} from "@/components/common";
import { UserFormDialog } from "@/components/users/UserFormDialog";
import { ResetPasswordDialog } from "@/components/users/ResetPasswordDialog";
import { UserPackagesSheet } from "@/components/users/UserPackagesSheet";
import { UserSessionsDialog } from "@/components/users/UserSessionsDialog";
import { UserSubscriptionSheet } from "@/components/users/UserSubscriptionSheet";
import { statusToneClasses } from "@/components/packages/packageTone";
import { PackageStatusBadge } from "@/components/packages/PackageStatusBadge";
import { UsageBar } from "@/components/UsageBar";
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
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { UserView } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { packageStatusLabel, packageStatusTone } from "@/lib/labels";
import {
  useDeleteUser,
  useMe,
  useResetAccountUsage,
  useUpdateUser,
  useUsersPage,
} from "@/lib/queries";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { UserFormMode } from "@/lib/schemas";
import { resolveUsersPage, USERS_PAGE_SIZE } from "@/lib/usersList";
import { t, useI18n } from "@/i18n";
import { useIsDesktop } from "@/lib/useIsDesktop";

const COLUMN_COUNT = 8;

function roleLabel(role: UserView["role"]) {
  return role === "admin" ? t("roles.admin") : t("roles.user");
}

/** 账号维度：只说账号本身能不能登录，套餐是否断流由旁边单独展示。 */
function UserStatusBadge({ status }: { status: UserView["status"] }) {
  const active = status === "active";
  return (
    <Badge
      variant="outline"
      title={
        active
          ? t("users.status.activeTitle")
          : t("users.status.disabledTitle")
      }
      className={cn(
        "gap-1.5 border-transparent font-normal",
        active
          ? "bg-primary/10 text-primary"
          : "bg-muted text-muted-foreground",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          active
            ? "bg-primary motion-safe:animate-pulse"
            : "bg-muted-foreground/40",
        )}
      />
      {active ? t("users.status.active") : t("users.status.disabled")}
    </Badge>
  );
}

/** 套餐维度：`active` 不占位，其余取名下最严重的一张，避免「断了流还显示正常」。 */
const PACKAGE_WORST_TITLES: Record<
  Exclude<UserView["package_worst_status"], "active">,
  string
> = {
  exhausted: "users.packageWorst.exhausted",
  expired: "users.packageWorst.expired",
  disabled: "users.packageWorst.disabled",
  none: "users.packageWorst.none",
};

function PackageWorstStatusBadge({
  status,
}: {
  status: UserView["package_worst_status"];
}) {
  if (status === "active") return null;

  const none = status === "none";
  return (
    <Badge
      variant="outline"
      title={t(PACKAGE_WORST_TITLES[status])}
      className={cn(
        "border-transparent font-normal",
        statusToneClasses[none ? "muted" : packageStatusTone(status)],
      )}
    >
      {none ? t("users.packageWorst.noPackage") : packageStatusLabel(status)}
    </Badge>
  );
}

/** 订阅维度：只看名下有没有套餐；无套餐时后端不会生成可用订阅。 */
function SubscriptionStatusBadge({ user }: { user: UserView }) {
  const bound = user.package_count > 0;
  return (
    <Badge
      variant="outline"
      className={cn(
        "border-transparent font-normal whitespace-nowrap",
        bound
          ? "bg-primary/10 text-primary"
          : "bg-muted text-muted-foreground",
      )}
    >
      {bound
        ? t("users.subscriptionStatus.on")
        : t("users.subscriptionStatus.off")}
    </Badge>
  );
}

/**
 * 账户级「超出总额度」：与套餐实例的「已用尽」区分。
 * 后者只看单张卡，前者是 users.quota_bytes 这道跨套餐总闸，命中后全站节点都停用。
 */
function QuotaExceededBadge() {
  return (
    <Badge
      variant="destructive"
      className="gap-1 font-normal"
      title={t("users.quotaExceededTitle")}
    >
      <TriangleAlertIcon className="size-3" />
      {t("users.quotaExceeded")}
    </Badge>
  );
}

/** 套餐列的「N 张」入口：点开就能看到每张卡的 套餐名 · 已用/额度 · 状态。 */
function PackageBreakdownPopover({ user }: { user: UserView }) {
  const packages = user.packages ?? [];
  const count = user.package_count;

  if (count === 0) {
    return (
      <Badge
        variant="outline"
        className="font-normal text-muted-foreground"
        title={t("users.noPackagesTitle")}
      >
        {t("users.packageCount", { n: 0 })}
      </Badge>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-6 rounded-full px-2 text-xs font-normal text-muted-foreground"
          aria-label={t("users.packageBreakdown.aria", {
            username: user.username,
            count,
          })}
          title={t("users.packageBreakdown.triggerTitle", { count })}
        >
          {t("users.packageCount", { n: count })}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80">
        <PopoverHeader>
          <PopoverTitle className="text-sm">{t("users.packageBreakdown.title")}</PopoverTitle>
          <PopoverDescription className="text-xs">
            {t("users.packageBreakdown.desc", { count })}
          </PopoverDescription>
        </PopoverHeader>
        <ul className="flex flex-col divide-y divide-border">
          {packages.map((item) => (
            <li
              key={item.id}
              className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0"
            >
              <div className="min-w-0">
                <p className="truncate text-xs font-medium">
                  {item.package_name}
                </p>
                <p className="mt-0.5 font-mono type-micro text-muted-foreground">
                  {formatBytes(item.used_bytes)} /{" "}
                  {formatBytes(item.quota_bytes, { zeroAsUnlimited: true })}
                </p>
              </div>
              <PackageStatusBadge status={item.status} />
            </li>
          ))}
        </ul>
        {count > packages.length ? (
          <p className="type-micro leading-normal text-muted-foreground">
            {t("users.packageBreakdown.onlyFirst", {
              shown: packages.length,
            })}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function EmptyRow({
  searching,
  onCreate,
  onClearSearch,
}: {
  searching: boolean;
  onCreate: () => void;
  onClearSearch: () => void;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
        <EmptyState
          size="sm"
          icon={UsersIcon}
          title={searching ? t("users.emptySearch") : t("users.emptyNoUsers")}
          description={
            searching ? t("users.emptySearchDesc") : t("users.emptyDesc")
          }
          action={
            searching ? (
              <Button variant="outline" size="sm" onClick={onClearSearch}>
                <XIcon className="icon-sm" />
                {t("users.clearSearch")}
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={onCreate}>
                <PlusIcon className="icon-md" />
                {t("users.create")}
              </Button>
            )
          }
        />
      </TableCell>
    </TableRow>
  );
}

function DeleteUserDialog({
  user,
  open,
  onOpenChange,
  onDeleted,
}: {
  user: UserView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 删除成功后让列表回退越界页码；刷新由 mutation 的缓存失效负责。 */
  onDeleted?: () => void;
}) {
  const deleteUser = useDeleteUser();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && deleteUser.isPending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive">
            <Trash2Icon className="icon-lg" />
          </AlertDialogMedia>
          <AlertDialogTitle>{t("users.delete.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("users.delete.desc", {
              username: user.username,
              count: user.package_count,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleteUser.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteUser.isPending}
            onClick={(event) => {
              event.preventDefault();
              deleteUser.mutate(user.id, {
                onSuccess: () => {
                  toast.success(t("users.delete.success"));
                  onOpenChange(false);
                  onDeleted?.();
                },
                onError: (error) => {
                  if (isApplySavedFailureError(error)) {
                    // 用户已删除（写库成功），关闭确认框；全局红框展示 apply 失败。
                    onOpenChange(false);
                    onDeleted?.();
                    return;
                  }
                  toast.error(
                    errorText(error, t("users.delete.error")),
                  );
                },
              });
            }}
          >
            {t("common.delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ResetAccountUsageDialog({
  user,
  open,
  onOpenChange,
}: {
  user: UserView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const resetUsage = useResetAccountUsage();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && resetUsage.isPending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/10 text-warning">
            <RotateCcwIcon className="icon-lg" />
          </AlertDialogMedia>
          <AlertDialogTitle>{t("users.resetUsage.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("users.resetUsage.desc", {
              username: user.username,
              used: formatBytes(user.used_bytes),
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={resetUsage.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={resetUsage.isPending}
            onClick={(event) => {
              event.preventDefault();
              resetUsage.mutate(user.id, {
                onSuccess: () => {
                  toast.success(t("users.resetUsage.success"));
                  onOpenChange(false);
                },
                onError: (error) => {
                  if (isApplySavedFailureError(error)) {
                    onOpenChange(false);
                    return;
                  }
                  toast.error(
                    errorText(error, t("users.resetUsage.error")),
                  );
                },
              });
            }}
          >
            {t("users.resetUsage.action")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export default function UsersPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const isDesktop = useIsDesktop();
  const [searchParams, setSearchParams] = useSearchParams();
  const q = (searchParams.get("q") ?? "").trim();
  const [searchInput, setSearchInput] = useState(q);
  const [trackedQ, setTrackedQ] = useState(q);
  /** 服务端页码（1-based）；每页 50 条，offset = (page - 1) * 50。 */
  const [page, setPage] = useState(1);
  const listTopRef = useRef<HTMLDivElement>(null);
  const pendingPageScroll = useRef(false);
  const users = useUsersPage(q, page);
  const me = useMe();
  const updateUser = useUpdateUser();

  const [formState, setFormState] = useState<{
    mode: UserFormMode;
    user?: UserView;
  } | null>(null);
  const [resetUser, setResetUser] = useState<UserView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UserView | null>(null);
  const [usageResetTarget, setUsageResetTarget] = useState<UserView | null>(
    null,
  );
  const [packagesUser, setPackagesUser] = useState<UserView | null>(null);
  const [subscriptionUser, setSubscriptionUser] = useState<UserView | null>(
    null,
  );
  const [sessionsUser, setSessionsUser] = useState<UserView | null>(null);

  // 浏览器前进/后退改变 ?q 时同步输入框；用 render 期间的派生状态避免额外 effect 渲染。
  // 搜索变化同时回到第一页：否则搜出 12 条却停在第 4 页会是一片空白。
  if (q !== trackedQ) {
    setTrackedQ(q);
    setSearchInput(q);
    setPage(1);
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      if (searchInput.trim() === q) return;
      const next = new URLSearchParams(searchParams);
      const trimmed = searchInput.trim();
      if (trimmed) next.set("q", trimmed);
      else next.delete("q");
      setSearchParams(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, q, searchParams, setSearchParams]);

  /**
   * 翻页：新页请求期间用骨架遮住上一页数据（`keepPreviousData` 只保留
   * 页脚 / total），并把页面滚回列表顶部；否则新页从上一页底部开始，像错位。
   */
  function changePage(next: number) {
    if (next === page) return;
    pendingPageScroll.current = true;
    setPage(next);
  }

  useEffect(() => {
    if (!pendingPageScroll.current) return;
    pendingPageScroll.current = false;
    listTopRef.current?.scrollIntoView({ block: "start" });
  }, [page]);

  function commitSearch() {
    const trimmed = searchInput.trim();
    if (trimmed === q) return;
    const next = new URLSearchParams(searchParams);
    if (trimmed) next.set("q", trimmed);
    else next.delete("q");
    setSearchParams(next, { replace: true });
  }

  function clearSearch() {
    setSearchInput("");
    const next = new URLSearchParams(searchParams);
    next.delete("q");
    setSearchParams(next, { replace: true });
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitSearch();
    }
  }

  function toggleStatus(user: UserView) {
    const nextStatus = user.status === "active" ? "disabled" : "active";
    updateUser.mutate(
      { id: user.id, input: { status: nextStatus } },
      {
        onSuccess: () => {
          toast.success(
            nextStatus === "disabled"
              ? t("users.toggle.disabledToast", { username: user.username })
              : t("users.toggle.enabledToast", { username: user.username }),
          );
        },
        onError: (error) => {
          if (isApplySavedFailureError(error)) return;
          toast.error(
            errorText(error, t("users.toggle.error")),
          );
        },
      },
    );
  }

  // 服务端分页：当前页的数据由后端按 limit/offset 返回，页数用 total 算；
  // 旧后端没有 total 时 resolveUsersPage 退回客户端切页（见 lib/usersList.ts）。
  const pageInfo = resolveUsersPage(users.data, page, USERS_PAGE_SIZE);
  const pageItems = pageInfo.items;
  // 搜索已在上面把页码重置到 1；删除 / 停用或别人删人让当前页越界时，
  // 在 render 期间夹回最后一页，不额外跑一轮 effect。
  if (page !== pageInfo.page) setPage(pageInfo.page);
  const showError = users.isError;
  // keepPreviousData 保留了上一页的 total/pages，让页码不闪断；但行数据是
  // 上一页的，必须用骨架遮住，等新页到达后再一次性替换。
  const loadingPage = users.isPending || users.isPlaceholderData;
  const errorMessage = errorText(
    users.error,
    t("users.loadError"),
  );

  function renderUserIdentity(user: UserView) {
    return (
      // 40px 行高基线：名字与 short_code 收进同一行，不再占两行。
      <div className="flex min-w-0 items-center gap-2.5">
        <Avatar size="sm">
          <AvatarFallback>
            {user.username.slice(0, 1).toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate font-medium">{user.username}</span>
          <span
            className="shrink-0 font-mono text-[13px] text-muted-foreground"
            title={user.short_code}
          >
            {user.short_code}
          </span>
        </div>
      </div>
    );
  }

  function renderUserRole(user: UserView) {
    return (
      <Badge
        variant={user.role === "admin" ? "secondary" : "outline"}
        className="font-normal"
      >
        {user.role === "admin" ? <ShieldIcon className="size-3" /> : null}
        {roleLabel(user.role)}
      </Badge>
    );
  }

  function renderUserStatus(user: UserView) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <UserStatusBadge status={user.status} />
        <PackageWorstStatusBadge status={user.package_worst_status} />
        {user.quota_exceeded ? <QuotaExceededBadge /> : null}
      </div>
    );
  }

  function renderUserTraffic(user: UserView) {
    return (
      <div className="space-y-1">
        {user.package_count === 0 ? (
          <p
            className="w-48 text-[13px] text-muted-foreground"
            title={t("users.noPackagesTitle")}
          >
            —
          </p>
        ) : (
          <UsageBar
            usedBytes={user.package_used_bytes}
            quotaBytes={user.package_quota_bytes}
            label={null}
            align="end"
            className="w-48"
          />
        )}
        {user.quota_exceeded ? (
          <p
            className="type-micro leading-normal text-destructive"
            title={t("users.quotaUsedTitle", {
              used: formatBytes(user.used_bytes),
              quota: formatBytes(user.quota_bytes),
            })}
          >
            {t("users.quotaUsedFull")}
          </p>
        ) : null}
      </div>
    );
  }

  function renderUserSubscription(user: UserView) {
    return <SubscriptionStatusBadge user={user} />;
  }

  function renderUserCreated(user: UserView) {
    return (
      <span
        className="text-[13px] tabular-nums text-muted-foreground"
        title={formatAbsoluteTime(user.created_at)}
      >
        {formatRelativeTime(user.created_at)}
      </span>
    );
  }

  function renderUserActions(user: UserView) {
    const isSelf = user.id === me.data?.id;

    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("users.actions.aria", {
              username: user.username,
            })}
          >
            <MoreHorizontalIcon className="icon-md" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem
            onSelect={() => setFormState({ mode: "edit", user })}
          >
            <PencilIcon className="icon-sm" />
            {t("users.actions.edit")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setSubscriptionUser(user)}>
            <Link2Icon className="icon-sm" />
            {t("users.actions.subscription")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setResetUser(user)}>
            <KeyRoundIcon className="icon-sm" />
            {t("users.actions.resetPassword")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={isSelf || updateUser.isPending}
            title={
              isSelf ? t("users.actions.cannotDisableSelf") : undefined
            }
            onSelect={() => toggleStatus(user)}
          >
            <PowerIcon className="icon-sm" />
            {user.status === "active"
              ? t("users.actions.disable")
              : t("users.actions.enable")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setPackagesUser(user)}>
            <PackageIcon className="icon-sm" />
            {t("users.actions.managePackages")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setUsageResetTarget(user)}>
            <RotateCcwIcon className="icon-sm" />
            {t("users.actions.resetAccountUsage")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setSessionsUser(user)}>
            <MonitorSmartphoneIcon className="icon-sm" />
            {t("users.actions.sessions")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={isSelf}
            title={isSelf ? t("users.actions.cannotDeleteSelf") : undefined}
            onSelect={() => setDeleteTarget(user)}
          >
            <Trash2Icon className="icon-sm" />
            {t("common.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function renderRow(user: UserView) {
    return (
      <TableRow key={user.id}>
        <TableCell sticky="left" className="px-4">
          {renderUserIdentity(user)}
        </TableCell>
        <TableCell className="hidden px-4 xl:table-cell">
          {renderUserRole(user)}
        </TableCell>
        <TableCell className="px-4">
          {renderUserStatus(user)}
        </TableCell>
        <TableCell className="hidden px-4 xl:table-cell">
          {renderUserSubscription(user)}
        </TableCell>
        <TableCell className="px-4">
          <PackageBreakdownPopover user={user} />
        </TableCell>
        <TableCell className="px-4 text-right">
          {renderUserTraffic(user)}
        </TableCell>
        <TableCell className="hidden px-4 xl:table-cell">
          {renderUserCreated(user)}
        </TableCell>
        <TableCell sticky="right" className="px-4">
          {renderUserActions(user)}
        </TableCell>
      </TableRow>
    );
  }

  function renderCard(user: UserView) {
    return (
      <MobileDataCard
        key={user.id}
        title={user.username}
        subtitle={user.short_code}
        actions={renderUserActions(user)}
        fields={[
          { label: t("users.columns.role"), value: renderUserRole(user) },
          { label: t("users.columns.status"), value: renderUserStatus(user) },
          {
            label: t("users.columns.subscription"),
            value: renderUserSubscription(user),
          },
          {
            label: t("users.columns.packages"),
            value: <PackageBreakdownPopover user={user} />,
          },
          {
            label: t("users.columns.packageTraffic"),
            value: renderUserTraffic(user),
          },
          {
            label: t("users.columns.createdAt"),
            value: renderUserCreated(user),
          },
        ]}
      />
    );
  }


  return (
    <div className="animate-enter space-y-6">
      <ApplyPendingNotice watcher={applyWatch} />
      <PageHeader
        title={t("users.title")}
        actions={
          <Button onClick={() => setFormState({ mode: "create" })}>
            <PlusIcon className="icon-md" />
            {t("users.create")}
          </Button>
        }
      />

      <Card ref={listTopRef} className="gap-0 overflow-hidden">
        <CardHeader className="border-b border-border">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              {t("users.list")}
              {users.data && !users.isError ? (
                <Badge
                  variant="secondary"
                  className="font-mono type-micro font-normal text-muted-foreground"
                >
                  {pageInfo.total}
                </Badge>
              ) : null}
            </CardTitle>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-72">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 icon-md -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t("users.searchPlaceholder")}
                  aria-label={t("users.searchAria")}
                  className="pr-8 pl-8"
                />
                {searchInput ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("users.clearSearch")}
                    className="absolute top-1/2 right-1 -translate-y-1/2"
                    onClick={clearSearch}
                  >
                    <XIcon className="icon-sm" />
                  </Button>
                ) : null}
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void users.refetch()}
                disabled={users.isFetching}
              >
                <RefreshCwIcon
                  className={cn(
                    "icon-md",
                    users.isFetching && "animate-spin",
                  )}
                />
                {t("common.refresh")}
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-0" aria-busy={loadingPage}>
          {loadingPage && isDesktop ? (
            <SkeletonTable rows={6} columns={COLUMN_COUNT} />
          ) : null}
          {loadingPage && !isDesktop ? (
            <div className="space-y-3 p-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <SkeletonCard key={index} lines={5} />
              ))}
            </div>
          ) : null}
          {isDesktop && !loadingPage ? (
          <div>
          <Table className="min-w-0 xl:min-w-[1040px]">
            <TableCaption className="sr-only">{t("users.tableCaption")}</TableCaption>
            <TableHeader className="bg-muted/30">
              <TableRow>
                {[
                  { label: t("users.columns.user") },
                  { label: t("users.columns.role") },
                  { label: t("users.columns.status") },
                  { label: t("users.columns.subscription") },
                  { label: t("users.columns.packages") },
                  {
                    label: t("users.columns.packageTraffic"),
                    numeric: true,
                  },
                  { label: t("users.columns.createdAt") },
                  { label: t("users.columns.actions") },
                ].map(({ label, numeric }, index, columns) => (
                  <TableHead
                    key={label}
                    sticky={
                      index === 0
                        ? "left"
                        : index === columns.length - 1
                          ? "right"
                          : undefined
                    }
                    className={cn(
                      "h-9 px-4 text-xs font-medium tracking-wide text-muted-foreground",
                      numeric && "text-right",
                      // 1024 侧栏展开后约 736px：角色 / 订阅 / 创建时间收起到
                      // xl（1440）再显示，保证用户、状态、套餐、流量与操作可见。
                      [1, 3, 6].includes(index) && "hidden xl:table-cell",
                    )}
                  >
                    <span className="block">{label}</span>
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {showError ? (
                <ListErrorRow
                  colSpan={COLUMN_COUNT}
                  title={t("users.loadFailed")}
                  message={errorMessage}
                  retrying={users.isFetching}
                  onRetry={() => void users.refetch()}
                />
              ) : pageInfo.total === 0 ? (
                <EmptyRow
                  searching={Boolean(q)}
                  onCreate={() => setFormState({ mode: "create" })}
                  onClearSearch={clearSearch}
                />
              ) : (
                pageItems.map(renderRow)
              )}
            </TableBody>
          </Table>
          </div>
          ) : null}

          {!loadingPage && !isDesktop ? (
            <div className="space-y-3 p-3" aria-busy={false}>
              {showError ? (
                <Card size="sm" className="py-0">
                  <ListError
                    title={t("users.loadFailed")}
                    message={errorMessage}
                    retrying={users.isFetching}
                    onRetry={() => void users.refetch()}
                  />
                </Card>
              ) : pageInfo.total === 0 ? (
                <EmptyState
                  size="sm"
                  icon={UsersIcon}
                  title={
                    q ? t("users.emptySearch") : t("users.emptyNoUsers")
                  }
                  description={
                    q ? t("users.emptySearchDesc") : t("users.emptyDesc")
                  }
                  action={
                    q ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={clearSearch}
                      >
                        <XIcon className="icon-sm" />
                        {t("users.clearSearch")}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setFormState({ mode: "create" })}
                      >
                        <PlusIcon className="icon-md" />
                        {t("users.create")}
                      </Button>
                    )
                  }
                />
              ) : (
                pageItems.map(renderCard)
              )}
            </div>
          ) : null}

          {!showError && pageInfo.total > 0 && pageInfo.pages > 1 ? (
            <div
              data-slot="users-list-pagination"
              className="border-t border-border px-4 py-2.5"
            >
              <ListPagination
                page={pageInfo.page}
                pages={pageInfo.pages}
                summary={t("users.pagination.range", {
                  from: pageInfo.from,
                  to: pageInfo.to,
                  total: pageInfo.total,
                })}
                ariaLabel={t("users.pagination.aria")}
                onPageChange={changePage}
              />
            </div>
          ) : null}
        </CardContent>
      </Card>

      {formState ? (
        <UserFormDialog
          key={`${formState.mode}-${formState.user?.id ?? "new"}`}
          open
          mode={formState.mode}
          user={formState.user}
          onOpenChange={(open) => {
            if (!open) setFormState(null);
          }}
        />
      ) : null}

      {resetUser ? (
        <ResetPasswordDialog
          key={resetUser.id}
          open
          user={resetUser}
          onOpenChange={(open) => {
            if (!open) setResetUser(null);
          }}
        />
      ) : null}

      {deleteTarget ? (
        <DeleteUserDialog
          key={deleteTarget.id}
          open
          user={deleteTarget}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          // 删掉当前页唯一一行时直接回上一页，避免先请求越界页再闪一次空态；
          // 其它情况由 useDeleteUser 失效 ["users"] 刷新当前页。
          onDeleted={() => {
            if (page > 1 && pageItems.length <= 1) setPage(page - 1);
          }}
        />
      ) : null}

      {usageResetTarget ? (
        <ResetAccountUsageDialog
          key={usageResetTarget.id}
          open
          user={usageResetTarget}
          onOpenChange={(open) => {
            if (!open) setUsageResetTarget(null);
          }}
        />
      ) : null}

      {packagesUser ? (
        <UserPackagesSheet
          key={packagesUser.id}
          open
          user={packagesUser}
          onOpenChange={(open) => {
            if (!open) setPackagesUser(null);
          }}
        />
      ) : null}

      {subscriptionUser ? (
        <UserSubscriptionSheet
          key={subscriptionUser.id}
          open
          user={subscriptionUser}
          onOpenChange={(open) => {
            if (!open) setSubscriptionUser(null);
          }}
        />
      ) : null}

      {sessionsUser ? (
        <UserSessionsDialog
          key={sessionsUser.id}
          open
          user={sessionsUser}
          onOpenChange={(open) => {
            if (!open) setSessionsUser(null);
          }}
        />
      ) : null}
    </div>
  );
}
