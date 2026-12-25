/**
 * 「我的转发」计费开关的可见文案。
 *
 * 成员自助转发默认固定计费，只有管理员能关闭。原因不能只放在
 * `title` / `aria-label` 里：触屏与键盘用户看不到 hover 提示。开关旁必须
 * 同时显示当前状态与原因，而且关闭计费时不能误写成「仅管理员可关闭」。
 */
export interface ForwardBillingNotice {
  /** 当前状态：计费中 / 不计费。 */
  stateKey:
    | "me.forwards.countTrafficOn"
    | "me.forwards.countTrafficOff";
  /** 为什么会是当前状态：成员固定计费 / 管理员关闭。 */
  reasonKey:
    | "me.forwards.countTrafficLockedShort"
    | "me.forwards.countTrafficAdminOff";
  /** true = 计费中。 */
  billing: boolean;
}

export function forwardBillingNotice(
  countTraffic: boolean,
): ForwardBillingNotice {
  return countTraffic
    ? {
        stateKey: "me.forwards.countTrafficOn",
        reasonKey: "me.forwards.countTrafficLockedShort",
        billing: true,
      }
    : {
        stateKey: "me.forwards.countTrafficOff",
        reasonKey: "me.forwards.countTrafficAdminOff",
        billing: false,
      };
}
