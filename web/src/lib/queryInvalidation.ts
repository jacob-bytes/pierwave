/**
 * 写操作成功后的缓存失效清单。
 *
 * `queries.ts` 里的 onSuccess 直接列出要失效的 key（源码可见、评审可查），
 * 这里只提供最小的遍历失效实现，方便 `node --test` 用 mock client 断言行为。
 */

/** 只依赖 `invalidateQueries` 的最小客户端形状，QueryClient 与测试 mock 都满足。 */
export interface QueryInvalidator {
  invalidateQueries(filters: { queryKey: readonly unknown[] }): unknown;
}

/** 逐个失效显式列出的 key；顺序即调用方给出的顺序，空列表是 no-op。 */
export function invalidateQueryKeys(
  client: QueryInvalidator,
  keys: readonly (readonly unknown[])[],
): void {
  for (const key of keys) {
    void client.invalidateQueries({ queryKey: key });
  }
}
