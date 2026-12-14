import { SkeletonLine } from "@/components/common";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";

/**
 * 登录页专用骨架：`/login` 在等 `/api/v1/auth/me` 返回（判断是否已登录）时
 * 用它占位，而不是站内数据页的通用骨架。
 *
 * 单独成文件，登录页本身才能走路由级 lazy：公开状态页 / 登录页的首屏
 * 不必为了这个骨架静态加载登录表单（及其依赖）。
 *
 * 形态与真实登录页逐块一致：同一层居中容器、`max-w-sm`、品牌区、两张输入、
 * 一个按钮、底部提示行；`.auth-glow` 在这里就渲染，校验完成后不会突然多出一层
 * 背景光晕。所有占位块 `aria-hidden`，状态由外层 `role="status"` 朗读。
 */
export function LoginSkeleton({ label }: { label: string }) {
  const { t } = useI18n();
  return (
    <div className="relative grid min-h-full place-items-center overflow-hidden bg-background p-6">
      <div
        aria-hidden="true"
        className="auth-glow pointer-events-none absolute inset-0"
      />
      <div className="relative w-full max-w-sm">
        <div role="status" aria-busy="true" aria-label={label}>
          <div
            aria-hidden="true"
            className="mb-7 flex flex-col items-center gap-4 text-center"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <Skeleton className="size-10 shrink-0 rounded-xl" />
              <div className="flex min-w-0 flex-col justify-center gap-1.5">
                <SkeletonLine className="h-4 w-28 max-w-full" />
                <SkeletonLine className="h-3 w-36 max-w-full" />
              </div>
            </div>
          </div>

          <Card aria-hidden="true">
            <CardContent>
              <div className="space-y-4">
                <div className="space-y-2">
                  {/* 高度对齐真实 Label 的行盒（text-sm + leading-tight=1.35em），
                      可见的骨架条仍保持 14px，避免加载完成时整张卡片变高。 */}
                  <div className="flex h-[1.35em] items-center">
                    <SkeletonLine className="h-3.5 w-14" />
                  </div>
                  <Skeleton className="h-8 w-full rounded-md" />
                </div>
                <div className="space-y-2">
                  <div className="flex h-[1.35em] items-center">
                    <SkeletonLine className="h-3.5 w-12" />
                  </div>
                  <Skeleton className="h-8 w-full rounded-md" />
                </div>
                <Skeleton className="h-8 w-full rounded-md max-sm:min-h-11" />
              </div>
            </CardContent>
          </Card>

          {/* 提示行用真实文案（不可见）占位：中英文换行的行数不同，
              只有按真实文本排版才能保证加载完成时卡片不上下移动。 */}
          <div aria-hidden="true" className="relative mt-4">
            <p className="invisible flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-xs">
              <span>{t("login.hint")}</span>
              <span className="text-border">|</span>
              <span>{t("login.statusLink")}</span>
            </p>
            <div className="absolute inset-x-0 top-0 flex justify-center">
              <SkeletonLine className="h-3.5 w-48 max-w-full" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
