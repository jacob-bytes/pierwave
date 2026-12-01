import { useState } from "react";
import { InfoIcon, KeyRoundIcon } from "lucide-react";
import { ChangePasswordDialog } from "@/components/settings/ChangePasswordDialog";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useI18n } from "@/i18n";

/**
 * 用户端「账户安全」：概览页上唯一的常驻改密入口。
 *
 * 复用顶栏账号菜单里的同一个 [`ChangePasswordDialog`]：校验（≥8 位、两次一致、
 * 新旧不同）、`aria-describedby` 关联、后端错误透出、成功 toast 都只维护一份，
 * 不因为多开一个入口就复制一套表单。
 *
 * 卡内只留一条事实：改密后后端会吊销其它会话（`delete_others`），当前会话保留。
 * 不写「定期更换密码」这类建议——它不改变用户的操作，只是多一行噪声。
 */
export function AccountSecurityCard() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <Card data-slot="me-account-security-card" className="gap-4">
      {/*
        与「登录设备」卡同构：标题在左、动作在右。
        `flex-wrap` + 按钮 `ms-auto` 让 390 下按钮需要换行时仍靠右，
        标题 `min-w-0 truncate` 保证不会把卡片撑出横向滚动。
      */}
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle className="min-w-0 truncate text-sm font-medium">
          {t("me.accountSecurityTitle")}
        </CardTitle>
        <Button
          data-slot="me-change-password"
          variant="outline"
          size="sm"
          className="ms-auto shrink-0 whitespace-nowrap"
          onClick={() => setOpen(true)}
        >
          <KeyRoundIcon className="size-3.5" aria-hidden="true" />
          {t("me.changePassword")}
        </Button>
      </CardHeader>
      <CardContent>
        <p
          data-slot="me-account-security-note"
          className="flex items-start gap-1.5 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <InfoIcon
            className="mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-0">{t("me.accountSecurityDesc")}</span>
        </p>
      </CardContent>

      <ChangePasswordDialog open={open} onOpenChange={setOpen} />
    </Card>
  );
}
