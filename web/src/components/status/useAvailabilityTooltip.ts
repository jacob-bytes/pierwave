import { useCallback, useState, type KeyboardEvent } from "react";

/**
 * 点阵容器的浮层状态（每张卡 / 详情条一份）。
 *
 * 只保存单个格子：鼠标从一个格子移到另一个时，`show` 覆盖旧状态，
 * 页面上永远最多一个浮层。拆成独立文件是为了让组件文件只导出组件
 * （Fast Refresh），也方便点阵直接复用。
 */

/** 浮层里要展示的一格数据；标题与百分比由点阵预先算好。 */
export interface AvailabilityTooltipCell {
  /** `12/05 06:00–12:00`；旧后端日格是 `2026-12-01`；空槽为 null。 */
  title: string | null;
  /** 段内百分比文本（`83.3` / `98.13`）；无采样为 null。 */
  percentText: string | null;
  /** 0..1，用来选状态点颜色；无采样为 null。 */
  ratio: number | null;
  /** 采样数；缺失 / 0 不展示。 */
  samples: number | null;
}

export interface AvailabilityTooltipState extends AvailabilityTooltipCell {
  /** 格子身份（天组 + 段下标），用于 leave / blur 时只关自己。 */
  key: string;
  /** 真实格子节点：用于在布局变化后重新量坐标，避免浮层停在旧位置。 */
  element: HTMLElement;
}

/**
 * 一个点阵容器的浮层状态。
 *
 * 只保存单个格子：鼠标从一个格子移到另一个时，`show` 覆盖旧状态，
 * 页面上永远最多一个浮层。
 */
export function useAvailabilityTooltip() {
  const [open, setOpen] = useState<AvailabilityTooltipState | null>(null);

  const show = useCallback(
    (key: string, cell: AvailabilityTooltipCell, element: HTMLElement) => {
      setOpen({ key, ...cell, element });
    },
    [],
  );

  /** 不传 key = 无论当前是哪格都关；传 key = 只关这一格。 */
  const hide = useCallback((key?: string) => {
    setOpen((current) => {
      if (current === null) return null;
      if (key !== undefined && current.key !== key) return current;
      return null;
    });
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Escape") return;
      // Esc 只关浮层，不冒泡去关外层对话框 / 清空搜索框。
      event.stopPropagation();
      setOpen(null);
    },
    [],
  );

  return { open, show, hide, onKeyDown };
}

