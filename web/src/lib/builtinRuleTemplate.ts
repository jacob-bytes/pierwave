/**
 * 迁移 `0010_rule_templates.sql` 写入的内置默认模板：数据库里保存的是中文
 * 名称/说明（旧数据兼容，不能改历史迁移）。前端只在识别为「未被改过的内置
 * 模板」时按界面语言显示本地化名称/说明；管理员改过名称或说明后按自定义
 * 模板原样显示。
 */
type RuleTemplateLike = {
  id: string;
  name: string;
  description?: string;
};

export const BUILTIN_DEFAULT_RULE_TEMPLATE_ID =
  "00000000-0000-4000-8000-000000000001";
export const BUILTIN_DEFAULT_RULE_TEMPLATE_NAME = "默认";
export const BUILTIN_DEFAULT_RULE_TEMPLATE_DESCRIPTION =
  "大陆直连，其余走代理";

/** 是否仍是迁移写入的原样内置默认模板（id + 中文默认文案都未改）。 */
export function isBuiltinDefaultRuleTemplate(
  template: RuleTemplateLike,
): boolean {
  if (
    template.id !== BUILTIN_DEFAULT_RULE_TEMPLATE_ID ||
    template.name !== BUILTIN_DEFAULT_RULE_TEMPLATE_NAME
  ) {
    return false;
  }
  return (
    template.description === undefined ||
    template.description === BUILTIN_DEFAULT_RULE_TEMPLATE_DESCRIPTION
  );
}

export function ruleTemplateDisplayName(
  template: { id: string; name: string },
  translate: (key: string) => string,
): string {
  return template.id === BUILTIN_DEFAULT_RULE_TEMPLATE_ID &&
    template.name === BUILTIN_DEFAULT_RULE_TEMPLATE_NAME
    ? translate("rules.builtinDefaultName")
    : template.name;
}

export function ruleTemplateDisplayDescription(
  template: RuleTemplateLike,
  translate: (key: string) => string,
): string {
  return isBuiltinDefaultRuleTemplate(template)
    ? translate("rules.builtinDefaultDescription")
    : (template.description ?? "");
}

/**
 * 订阅管理列表行只带解析后的生效模板 id / name（没有 description）：同样
 * 对「未改过的内置默认模板」显示本地化名称，其余原样返回。
 */
export function subscriptionRuleTemplateName(
  row: {
    rule_template_id?: string | null;
    rule_template_name?: string | null;
  },
  translate: (key: string) => string,
): string {
  const name = (row.rule_template_name ?? "").trim();
  if (!name) return "";
  return row.rule_template_id === BUILTIN_DEFAULT_RULE_TEMPLATE_ID &&
    name === BUILTIN_DEFAULT_RULE_TEMPLATE_NAME
    ? translate("rules.builtinDefaultName")
    : name;
}

