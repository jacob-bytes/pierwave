/**
 * 顶栏「刷新」按钮的手动刷新闸门。
 *
 * 以前用 `useIsFetching() > 0` 判断转圈 / 禁用，后台轮询（refetchInterval）
 * 也会让它成立，导致用户想刷新时按钮是灰的。现在只跟踪用户手动发起的那一次
 * 刷新：后台轮询不再影响按钮，同时仍防止重复点击造成并发刷新。
 */
export class ManualRefreshGate {
  private inFlight = false;

  /** 尝试开始一次手动刷新；已有手动刷新在进行时返回 false。 */
  begin(): boolean {
    if (this.inFlight) return false;
    this.inFlight = true;
    return true;
  }

  /** 手动刷新结束（成功、失败或组件卸载后都必须调用）。 */
  end(): void {
    this.inFlight = false;
  }

  get active(): boolean {
    return this.inFlight;
  }
}
