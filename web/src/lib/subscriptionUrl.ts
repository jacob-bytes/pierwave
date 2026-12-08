import type { RuleTemplate, Subscription } from "@/lib/api";
import type { SubscriptionFormat } from "@/lib/subscriptionFormats";

/** P6：订阅行实际生效的规则模板名；空串表示全局默认 / 内置规则。 */
export function effectiveRuleTemplateName(row: Subscription): string {
  return (row.rule_template_name ?? "").trim();
}

/**
 * 订阅地址由后端返回（已按设置解析）；旧版后端缺字段时回退到当前 origin。
 *
 * 选中非默认模板时带 `?rule=<id>`；默认模板不加参数，保持链接简洁。
 * 默认格式（clash）不带 `target`，其余格式统一加 `?target=<id>`。
 */
export function buildSubscriptionUrl(
  row: Subscription,
  template: RuleTemplate | null,
  format: SubscriptionFormat,
): string {
  const base =
    row.subscription_url ||
    `${window.location.origin}/api/v1/sub/${encodeURIComponent(row.short_code)}`;
  const params = new URLSearchParams();
  if (template && !template.is_default) params.set("rule", template.id);
  if (format !== "clash") params.set("target", format);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}
