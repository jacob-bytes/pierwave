import { FormField } from "@/components/FormField";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { MeNode } from "@/lib/api";
import {
  MANUAL_TARGET_VALUE,
  nodeTargetEndpoint,
  nodeTargetProblem,
  nodeTargetValue,
} from "@/lib/meNodeTarget";
import { useI18n } from "@/i18n";

interface MeNodeTargetPickerProps {
  /** 触发器的稳定 id，供 FormField 的 label / 焦点使用。 */
  id: string;
  /** `/me/summary` 的 `nodes`：当前会话用户授权范围内的节点。 */
  nodes: readonly MeNode[];
  /** 当前手填的目标地址 / 端口；选择器显示值由它们反推。 */
  host: string;
  port: string;
  /** 选中一个可用节点；手动填写时传 `null`，调用方清空目标字段。 */
  onPick: (node: MeNode | null) => void;
  disabled?: boolean;
}

/**
 * 「从我的节点选择」：把节点在订阅里实际使用的 `address:port` 回填到目标字段。
 *
 * 选择器不保存自己的状态，当前值完全由手填的地址 / 端口反推：
 * - 匹配到某个节点 → 显示节点名；
 * - 用户改过任意一个字段 → 不再匹配，自动回到「手动填写」；
 * - 选「手动填写」时由调用方清空地址 / 端口，否则当前值恰好等于某个节点
 *   地址 / 端口时，反推会立刻把选择器弹回该节点，看起来像没生效。
 *
 * 这样选择器只往下写一次，输入框也不会反向把选择器改回某个节点，
 * 不会出现两者互相 setState 的循环。地址为空 / 端口非法的节点仍然列出来，
 * 但禁用并在右侧写明原因，避免用户点了一个填不出端点的节点。
 */
export function MeNodeTargetPicker({
  id,
  nodes,
  host,
  port,
  onPick,
  disabled = false,
}: MeNodeTargetPickerProps) {
  const { t } = useI18n();
  const value = nodeTargetValue(nodes, host, port);
  const selected = nodes.find((node) => node.id === value);

  return (
    <FormField
      label={t("me.nodeTarget.label")}
      htmlFor={id}
      className="min-w-0"
    >
      <Select
        value={value}
        onValueChange={(next) => {
          if (next === MANUAL_TARGET_VALUE) {
            onPick(null);
            return;
          }
          onPick(nodes.find((node) => node.id === next) ?? null);
        }}
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          data-slot="me-node-target"
          aria-label={t("me.nodeTarget.aria")}
          className="w-full min-w-0"
        >
          <SelectValue placeholder={t("me.nodeTarget.manual")}>
            {selected?.name}
          </SelectValue>
        </SelectTrigger>
        {/* 窄屏下别让长节点名 / 长地址把下拉撑出视口。 */}
        <SelectContent
          position="popper"
          align="start"
          // 与触发器同宽（而不是被最长节点名撑成半屏）；窄屏再夹到视口内。
          // Viewport 默认在 popper 模式下锁定为触发器高度，这里放开成自动高度。
          className="w-(--radix-select-trigger-width) max-w-[calc(100vw-2rem)] [&_[data-radix-select-viewport]]:h-auto!"
        >
          <SelectItem
            value={MANUAL_TARGET_VALUE}
            data-slot="me-node-target-manual"
            textValue={t("me.nodeTarget.manual")}
            className="min-w-0 [&>span:last-child]:min-w-0"
          >
            {t("me.nodeTarget.manual")}
          </SelectItem>
          {nodes.map((node) => {
            const problem = nodeTargetProblem(node);
            return (
              <SelectItem
                key={node.id}
                value={node.id}
                data-slot="me-node-target-option"
                data-node-id={node.id}
                data-reason={problem ?? undefined}
                textValue={node.name}
                disabled={problem !== null}
                className="min-w-0 [&>span:last-child]:min-w-0"
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{node.name}</span>
                  <span
                    data-slot="me-node-target-endpoint"
                    className="max-w-[45%] shrink-0 truncate font-mono text-[11px] tabular-nums text-muted-foreground"
                  >
                    {nodeTargetEndpoint(node)}
                  </span>
                  {problem ? (
                    <span
                      data-slot="me-node-target-reason"
                      className="shrink-0 text-[11px] text-warning"
                    >
                      {t(problem)}
                    </span>
                  ) : null}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
    </FormField>
  );
}
