import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { MyChainsCard } from "@/components/me/MyChainsCard";
import { MyForwardsCard } from "@/components/me/MyForwardsCard";
import { MyForwardUsageCard } from "@/components/me/MyForwardUsageCard";
import { useMeShellSummary } from "@/lib/meShell";
import { useI18n } from "@/i18n";

/**
 * 我的转发：配额 + 列表 + 新建整块沿用 `MyForwardsCard`，
 * 四态（骨架 / 空态 / 错误 / 正常）与全部行内交互保持不变。
 * 下方追加近 7 天只读用量与「我的转发链」：转发链由管理员模板定义，用户只填目标。
 */
export default function MeForwardsPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const summary = useMeShellSummary();

  return (
    <div className="space-y-4">
      <ApplyPendingNotice watcher={applyWatch} />
      <MyForwardsCard summary={summary} />
      <MyForwardUsageCard />
      <MyChainsCard nodes={summary.nodes} />
    </div>
  );
}
