/**
 * 「一键防护」的两步编排（不依赖 React / fetch）。
 *
 * 顺序是契约的一部分：**先踢掉其他设备，再重置订阅链接**。任一步失败都
 * 抛出带步骤的 [`OneClickProtectError`]，调用方据此告诉用户究竟哪一步没成，
 * 不能把「踢人成功、重置失败」显示成整体成功。
 *
 * 依赖以函数注入，单元测试不需要 mock 网络。
 */

export type OneClickProtectStep = "revoke" | "reset";

export interface OneClickProtectDeps {
  /** 退出除当前设备外的所有会话，返回实际踢掉的台数。 */
  revokeOthers: () => Promise<{ revoked: number }>;
  /** 重置订阅链接，旧链接立即失效。 */
  resetSubscription: () => Promise<{ url: string }>;
}

export interface OneClickProtectResult {
  /** 已下线的其他设备数；可能为 0（本来就只有当前设备）。 */
  revoked: number;
  /** 重置后的订阅地址。 */
  url: string;
}

export class OneClickProtectError extends Error {
  readonly step: OneClickProtectStep;
  /** 底层错误（ApiError / 网络错误），供 `errorText` 取可读文案。 */
  readonly reason: unknown;

  constructor(step: OneClickProtectStep, reason: unknown) {
    super(`one-click protect failed at step: ${step}`);
    this.name = "OneClickProtectError";
    this.step = step;
    this.reason = reason;
  }
}

/** 先 revoke others，再 reset subscription；返回两步的结果。 */
export async function runOneClickProtect(
  deps: OneClickProtectDeps,
): Promise<OneClickProtectResult> {
  let revoked: number;
  try {
    revoked = (await deps.revokeOthers()).revoked;
  } catch (error) {
    throw new OneClickProtectError("revoke", error);
  }

  try {
    const reset = await deps.resetSubscription();
    return { revoked, url: reset.url };
  } catch (error) {
    throw new OneClickProtectError("reset", error);
  }
}
