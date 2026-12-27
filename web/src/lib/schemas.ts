import { z } from "zod";
import type { TFunction } from "@/i18n";
import { portFieldVisible } from "@/lib/chainPorts";
import {
  CHAIN_STRATEGIES,
  collectGroupIssues,
  parseWeight,
  weightFieldVisible,
} from "@/lib/chains";
import { CHAIN_TRANSPORTS, validateTls } from "@/lib/chainTls";
import {
  CHAIN_ENGINES,
  FORWARD_ENGINES,
  nftablesMultiMemberGroups,
  tunnelIssues,
} from "@/lib/engines";
import {
  ANY_INBOUND_TAG,
  isReservedOutboundTag,
  OUTBOUND_PROTOCOLS,
  OUTBOUND_TAG_PATTERN,
} from "@/lib/outbounds";
import {
  isCombinationAllowed,
  isNodeProtocol,
  isNodeSecurity,
  isNodeTransport,
  isValidSni,
} from "@/lib/protocols";
import { PROTOCOL_MODES } from "@/lib/protocolMode";
import { proxyProtocolAvailable } from "@/lib/proxyProtocol";
import { isValidPublicBaseUrl } from "@/lib/publicBase";
import {
  isValidAnnouncementInput,
  isValidContactEmailInput,
  isValidContactNoteInput,
  isValidContactUrlInput,
  isValidTelegramInput,
} from "@/lib/publicSite";
import {
  isValidQuotaGbInput,
  isValidQuotaOverrideGbInput,
} from "@/lib/quota";
import {
  isValidMasterCountryInput,
  isValidMasterGeoUrlInput,
} from "@/lib/masterLocation";
import { isValidPriceYuanInput } from "@/lib/store";
import { splitList } from "@/lib/subscriptionTemplates";
import { isValidPublicPortInput } from "@/lib/publicPort";
import {
  findFirstOverlongRuleLine,
  parseRuleLines,
  RULE_LINE_MAX_LENGTH,
} from "@/lib/ruleTemplates";
import {
  expectedKeyBytes,
  normalizeSsMethod,
  normalizeSsNetwork,
  SS_LEGACY_PASSWORD_MIN,
  SS_METHODS,
  SS_NETWORKS,
  ssKeyRequirementLabel,
  validateSsKey,
} from "@/lib/shadowsocks";
import { isValidSpeedLimitMbpsInput } from "@/lib/speed";
import { passwordWithinMaxBytes } from "@/lib/passwordRules";
import { dateInputToUnixEndOfDay } from "@/lib/time";
import { TUNNEL_SECURITY_MODES } from "@/lib/tunnelSecurity";
import { parseUpdateInterval } from "@/lib/updates";

/**
 * 校验消息全部由 `t` 生成。
 *
 * 表单在 `useMemo` 里以 `locale` 为依赖重建 schema，切换语言后重新校验
 * 就会显示对应语言的错误；消息本身不缓存，避免出现「中英混排」。
 */

/**
 * 实例覆写：空串 = 继承，0 = 显式不限。正数必须能换成至少 1 字节，
 * 避免 1e-12 这类输入被四舍五入成 0 后静默变成「不限」。
 */
function gbField(t: TFunction) {
  return z
    .string()
    .refine((value) => isValidQuotaOverrideGbInput(value), t("validation.gb"));
}

/**
 * 账户 / 套餐模板额度：按现有 UI 文案「留空表示不限」统一，0 不再被
 * 接受（后端 domain 对 quotas 的语义裁决也是 0 非法，见 docs/PLAN.md）。
 * 只改 web 时先把输入层挡掉；旧数据里的 0 仍按原值展示，不伪装成不限。
 */
function quotaGbField(t: TFunction) {
  return z
    .string()
    .refine((value) => isValidQuotaGbInput(value), t("validation.gbPositive"));
}

function optionalIntField(
  min: number,
  max: number,
  message: string,
) {
  return z.string().refine((value) => {
    const trimmed = value.trim();
    if (!trimmed) return true;
    if (!/^\d+$/.test(trimmed)) return false;
    const parsed = Number(trimmed);
    return parsed >= min && parsed <= max;
  }, message);
}

export function requiredIntField(
  min: number,
  max: number,
  message: string,
) {
  return z.string().refine((value) => {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return false;
    const parsed = Number(trimmed);
    return parsed >= min && parsed <= max;
  }, message);
}

function optionalDateField(t: TFunction) {
  return z
    .string()
    .refine(
      (value) => value === "" || dateInputToUnixEndOfDay(value) !== null,
      t("validation.invalidDate"),
    );
}

export function userFormSchema(t: TFunction, mode: "create" | "edit") {
  return z
    .object({
      username: z
        .string()
        .trim()
        .min(3, t("validation.usernameMin"))
        .max(32, t("validation.usernameMax")),
      password: z.string(),
      role: z.enum(["admin", "user"]),
      quota_gb: quotaGbField(t),
      /** 创建时可选绑定套餐；空串 = 不绑定，提交顺序由表单控制。 */
      package_id: z.string(),
      /**
       * P6：规则模板绑定。空串 = 未绑定（跟随套餐 / 全局默认）；
       * 提交时由 `ruleTemplateInputValue` 转成显式 `null`。
       */
      rule_template_id: z.string(),
      subscription_template_id: z.string(),
    })
    .superRefine((values, ctx) => {
      if (mode === "create") {
        if (values.password.length < 8) {
          ctx.addIssue({
            code: "custom",
            path: ["password"],
            message: t("validation.passwordMin"),
          });
        } else if (!passwordWithinMaxBytes(values.password)) {
          ctx.addIssue({
            code: "custom",
            path: ["password"],
            message: t("validation.passwordMax"),
          });
        }
      }
      if (mode === "edit" && values.password.length > 0) {
        if (values.password.length < 8) {
          ctx.addIssue({
            code: "custom",
            path: ["password"],
            message: t("validation.passwordMinOptional"),
          });
        } else if (!passwordWithinMaxBytes(values.password)) {
          ctx.addIssue({
            code: "custom",
            path: ["password"],
            message: t("validation.passwordMaxOptional"),
          });
        }
      }
    });
}

export type UserFormValues = z.infer<ReturnType<typeof userFormSchema>>;
export type UserFormMode = "create" | "edit";

export function resetPasswordSchema(t: TFunction) {
  return z.object({
    password: z
      .string()
      .min(8, t("validation.passwordMin"))
      .refine(
        (value) => passwordWithinMaxBytes(value),
        t("validation.passwordMax"),
      ),
  });
}

export type ResetPasswordValues = z.infer<
  ReturnType<typeof resetPasswordSchema>
>;

/** 当前登录用户修改自己的密码；成功后其它设备的会话会立即失效。 */
export function changePasswordSchema(t: TFunction) {
  return z
    .object({
      old_password: z.string().min(1, t("validation.oldPasswordRequired")),
      new_password: z
        .string()
        .min(8, t("validation.newPasswordMin"))
        .refine(
          (value) => passwordWithinMaxBytes(value),
          t("validation.newPasswordMax"),
        ),
      confirm_password: z.string().min(1, t("validation.confirmRequired")),
    })
    .superRefine((values, ctx) => {
      if (values.confirm_password !== values.new_password) {
        ctx.addIssue({
          code: "custom",
          path: ["confirm_password"],
          message: t("validation.confirmMismatch"),
        });
      }
      if (values.new_password && values.new_password === values.old_password) {
        ctx.addIssue({
          code: "custom",
          path: ["new_password"],
          message: t("validation.sameAsOld"),
        });
      }
    });
}

export type ChangePasswordValues = z.infer<
  ReturnType<typeof changePasswordSchema>
>;

/**
 * 设置页「常规」表单：面板名称、对外地址、Agent 升级并发与版本更新检测。
 *
 * 设置页拆成两个独立表单（常规 / 安全），各自只 PATCH 自己的键，
 * 避免保存一个 tab 时把另一个 tab 刚存的值覆盖回旧值。
 * 数值字段先用字符串承接，提交时再转数字；并发范围与后端白名单一致（1–5）。
 * 版本更新的两个设置项也在本表单内，由底部同一条保存栏一次提交；
 * 「发现新版本时通知」已移到通知页的事件列表，不在这里提交。
 */
export function settingsGeneralSchema(t: TFunction) {
  return z.object({
    panel_name: z
      .string()
      .trim()
      .min(1, t("validation.panelNameRequired"))
      .max(64, t("validation.panelNameMax")),
    agent_upgrade_concurrency: requiredIntField(
      1,
      5,
      t("validation.upgradeConcurrencyRange"),
    ),
    // 空串合法（= 按当前访问地址推导）；非法值在提交前就拦住。
    agent_base_url: z
      .string()
      .refine(isValidPublicBaseUrl, t("validation.publicBaseUrl")),
    subscription_base_url: z
      .string()
      .refine(isValidPublicBaseUrl, t("validation.publicBaseUrl")),
    update_check_enabled: z.boolean(),
    update_check_interval_hours: z
      .string()
      .refine(
        (value) => parseUpdateInterval(value) !== null,
        t("settings.updates.intervalInvalid"),
      ),
    /** 公开状态页总开关；与账期隐私开关都由页面底部保存栏统一提交。 */
    public_status_enabled: z.boolean(),
    public_billing_visible: z.boolean(),
    /** 公开详情 24h 资源趋势的两个开关；默认关闭，依赖总开关与页面开关。 */
    public_server_metrics: z.boolean(),
    public_server_conn_process: z.boolean(),
    /*
     * 主控位置：人工覆盖为空 = 跟随自动探测；探测端点为空 = 使用内置地址。
     * 两者都随常规表单一次提交，和「公开主控位置」开关同一条 PATCH。
     */
    master_country_override: z
      .string()
      .refine(isValidMasterCountryInput, t("validation.masterCountryCode")),
    master_geo_auto: z.boolean(),
    master_geo_url: z
      .string()
      .refine(isValidMasterGeoUrlInput, t("validation.masterGeoUrl")),
    public_master_location: z.boolean(),
    /*
     * 对外信息：联系方式会出现在用户端「联系管理员」链接上；
     * 公告显示在用户门户顶部。空串 = 不展示，旧后端缺键时表单也是空串。
     */
    contact_telegram: z
      .string()
      .refine(isValidTelegramInput, t("validation.contactTelegram")),
    contact_email: z
      .string()
      .refine(isValidContactEmailInput, t("validation.contactEmail")),
    contact_url: z
      .string()
      .refine(isValidContactUrlInput, t("validation.contactUrl")),
    contact_note: z
      .string()
      .refine(isValidContactNoteInput, t("validation.contactNote")),
    announcement: z
      .string()
      .refine(isValidAnnouncementInput, t("validation.announcementMax")),
    announcement_level: z.enum(["info", "warning"]),
  });
}

/** 设置页「安全」表单：登录失败上限、锁定时长、会话有效期。 */
export function settingsSecuritySchema(t: TFunction) {
  return z.object({
    login_max_attempts: requiredIntField(
      1,
      20,
      t("validation.attemptsRange"),
    ),
    login_lock_secs: requiredIntField(60, 86400, t("validation.lockRange")),
    /**
     * 旧后端不返回该键；仅当已加载的设置包含它时才会编辑 / 提交，
     * 因此表单值允许缺省（隐藏的开关不参与保存）。
     */
    login_ip_lock_enabled: z.boolean().optional(),
    session_ttl_hours: requiredIntField(
      1,
      720,
      t("validation.sessionRange"),
    ),
  });
}

export type SettingsGeneralValues = z.infer<
  ReturnType<typeof settingsGeneralSchema>
>;

export type SettingsSecurityValues = z.infer<
  ReturnType<typeof settingsSecuritySchema>
>;

/** 套餐节点范围的三态：全部 / 指定 / 一个都不给。 */
export const PACKAGE_NODE_SCOPES = ["all", "selected", "none"] as const;

export type PackageNodeScope = (typeof PACKAGE_NODE_SCOPES)[number];

export function packageFormSchema(t: TFunction) {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(1, t("validation.packageNameRequired"))
        .max(64, t("validation.packageNameMax")),
      quota_gb: quotaGbField(t),
      /** 限速档位（Mbps 文本）；空串 / 0 = 不限。提交时由 `mbpsInputToKbps` 转 kbps。 */
      speed_limit_mbps: z
        .string()
        .refine(
          (value) => isValidSpeedLimitMbpsInput(value),
          t("packages.form.speedLimitRange"),
        ),
      period_days: optionalIntField(1, 3650, t("validation.periodRange")),
      direction: z.enum(["both", "upload", "download"]),
      node_ratio: z.string().refine((value) => {
        const trimmed = value.trim();
        if (!trimmed) return false;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) && parsed > 0 && parsed <= 10;
      }, t("validation.ratioRange")),
      node_scope: z.enum(PACKAGE_NODE_SCOPES),
      node_ids: z.array(z.string()),
      /** P6：套餐默认规则模板。空串 = 不设置（回落到全局默认）。 */
      rule_template_id: z.string(),
      subscription_template_id: z.string(),
      /** 自助转发条数（文本）；空串 = 0（不支持）。 */
      forward_limit: z.string().refine((value) => {
        const trimmed = value.trim();
        if (!trimmed) return true;
        if (!/^\d+$/.test(trimmed)) return false;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) && parsed >= 0;
      }, t("validation.forwardLimitRange")),
      /** 允许自助转发的服务器；空数组 = 一个都不允许。 */
      forward_server_ids: z.array(z.string()),
      /** 自助建链条数（文本）；空串 = 0（不支持）。 */
      chain_limit: z.string().refine((value) => {
        const trimmed = value.trim();
        if (!trimmed) return true;
        if (!/^\d+$/.test(trimmed)) return false;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) && parsed >= 0;
      }, t("validation.chainLimitRange")),
      /** 允许自助使用的链模板；空数组 = 一个都不允许。 */
      chain_template_ids: z.array(z.string()),
      /** 商店：是否上架。 */
      store_visible: z.boolean(),
      /** 商店售价（元文本）；空串 = 未定价，上架时必须填写。 */
      store_price_yuan: z
        .string()
        .refine(
          (value) => isValidPriceYuanInput(value),
          t("packages.store.priceRange"),
        ),
      /** 商店排序（数字文本）；空串 = 0，越大越靠前。 */
      store_sort: z.string().refine((value) => {
        const trimmed = value.trim();
        if (!trimmed) return true;
        if (!/^\d+$/.test(trimmed)) return false;
        return Number.isSafeInteger(Number(trimmed));
      }, t("packages.store.sortRange")),
      /** 商店卖点；空串 = 不显示。 */
      store_note: z
        .string()
        .max(500, t("packages.store.noteRange")),
    })
    .superRefine((values, ctx) => {
      // 「一个都不给」用空数组表达，是合法状态；只有「指定」才要求至少一个。
      if (values.node_scope === "selected" && values.node_ids.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["node_ids"],
          message: t("validation.selectNode"),
        });
      }
      // 上架必须有价格：没有价格就提交，用户会在商店里看到一张买不了的卡。
      if (values.store_visible && !values.store_price_yuan.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["store_price_yuan"],
          message: t("packages.store.priceRequired"),
        });
      }
    });
}

export type PackageFormValues = z.infer<
  ReturnType<typeof packageFormSchema>
>;

function packageTermFields(t: TFunction) {
  return {
    expires_at: optionalDateField(t),
    quota_override_gb: gbField(t),
    reset_day: optionalIntField(1, 31, t("validation.resetDayRange")),
  };
}

export function bindUserPackageSchema(t: TFunction) {
  return z.object({
    package_id: z.string().min(1, t("validation.selectPackage")),
    ...packageTermFields(t),
  });
}

export type BindUserPackageValues = z.infer<
  ReturnType<typeof bindUserPackageSchema>
>;

export function editUserPackageSchema(t: TFunction) {
  return z.object(packageTermFields(t));
}

export type EditUserPackageValues = z.infer<
  ReturnType<typeof editUserPackageSchema>
>;

export interface NodeFormSchemaOptions {
  /** 打开编辑弹窗时节点的三件套；用于判断用户是否真的改过组合。 */
  initialCombo?: {
    protocol: string;
    transport: string;
    security: string;
  };
  /**
   * 编辑旧节点且三件套未改动时，允许旧的不支持组合通过校验；
   * 保存会原样保留该组合（后端同样放行组合不变的原地修改）。
   */
  allowUnsupportedCombo?: boolean;
  /** 编辑旧 TLS 节点且证书绑定未改动时，允许暂时没有 cert_id。 */
  allowMissingCert?: boolean;
}

export function nodeFormSchema(
  t: TFunction,
  options: NodeFormSchemaOptions = {},
) {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(1, t("validation.nodeNameRequired"))
        .max(64, t("validation.nodeNameMax")),
      // 编辑旧节点时要能原样承载 socks / http 等历史值，白名单由下面的
      // 组合校验与组件里的下拉选项共同约束。
      protocol: z.string(),
      transport: z.string(),
      security: z.string(),
      /** TLS serverName / REALITY serverNames[0]；空串保持未填写。 */
      sni: z
        .string()
        .trim()
        .refine(
          (value) => value === "" || isValidSni(value),
          t("validation.sniInvalid"),
        ),
      /** 只有 `security = "tls"` 时才有意义；其它安全层提交时必须省略。 */
      cert_id: z.string(),
      port: z.string().refine((value) => {
        const trimmed = value.trim();
        if (!/^\d+$/.test(trimmed)) return false;
        const parsed = Number(trimmed);
        return parsed >= 1 && parsed <= 65535;
      }, t("validation.portRange")),
      /** 对外端口（NAT）：空串 = 与端口相同；有值必须在 1–65535。 */
      public_port: z
        .string()
        .refine(
          (value) => isValidPublicPortInput(value),
          t("validation.publicPortRange"),
        ),
      /** 带宽上限（Mbps 文本）；空串 / 0 = 不限。提交时由 `mbpsInputToKbps` 转 kbps。 */
      bandwidth_mbps: z
        .string()
        .refine(
          (value) => isValidSpeedLimitMbpsInput(value),
          t("nodes.form.bandwidthRange"),
        ),
      enabled: z.boolean(),
      /** 标签（逗号分隔文本，提交时拆成数组）；最多 8 个、单个 ≤24 字符。 */
      tags: z
        .string()
        .refine(
          (value) => splitList(value).length <= 8,
          t("validation.nodeTagsMax"),
        ),
      /** 地区单值（≤8 字符）；空串 = 未设置。 */
      region: z.string().trim().max(8, t("validation.nodeRegionMax")),
      /** Shadowsocks 专有字段；非 SS 协议下隐藏，提交时也不写进 config。 */
      ss_method: z.string(),
      ss_password: z.string(),
      ss_network: z.string(),
    })
    .superRefine((values, ctx) => {
      // 单个标签也有长度上限，逐项检查而不是只看总数。
      if (splitList(values.tags).some((tag) => Array.from(tag).length > 24)) {
        ctx.addIssue({
          code: "custom",
          path: ["tags"],
          message: t("validation.nodeTagMax"),
        });
      }
      const comboAllowed =
        isNodeProtocol(values.protocol) &&
        isNodeTransport(values.transport) &&
        isNodeSecurity(values.security) &&
        isCombinationAllowed(values.protocol, values.transport, values.security);
      const comboUnchanged =
        options.initialCombo !== undefined &&
        values.protocol === options.initialCombo.protocol &&
        values.transport === options.initialCombo.transport &&
        values.security === options.initialCombo.security;
      if (
        !comboAllowed &&
        !(options.allowUnsupportedCombo && comboUnchanged)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["transport"],
          message: t("validation.comboInvalid"),
        });
      }
      if (
        values.security === "tls" &&
        !values.cert_id.trim() &&
        !(options.allowMissingCert && comboUnchanged)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["cert_id"],
          message: t("validation.certRequired"),
        });
      }
      // SS 的 settings 由后端强校验：这里先按同一套方法白名单 / 密钥长度 /
      // network 拦一遍，错误挂到对应字段，避免提交后才收到 400。
      if (values.protocol === "shadowsocks") {
        const method = normalizeSsMethod(values.ss_method);
        if (!(SS_METHODS as readonly string[]).includes(method)) {
          ctx.addIssue({
            code: "custom",
            path: ["ss_method"],
            message: t("validation.ssMethodInvalid"),
          });
        } else {
          const check = validateSsKey(method, values.ss_password);
          if (!check.ok) {
            const bytes = expectedKeyBytes(method) ?? 0;
            ctx.addIssue({
              code: "custom",
              path: ["ss_password"],
              message:
                check.error === "key_too_short"
                  ? t("validation.ssKeyTooShort", {
                      min: SS_LEGACY_PASSWORD_MIN,
                    })
                  : check.error === "key_base64"
                    ? t("validation.ssKeyBase64", { bytes })
                    : t("validation.ssKeyLength", {
                        method: ssKeyRequirementLabel(method),
                        bytes,
                      }),
            });
          }
        }
        if (
          !(SS_NETWORKS as readonly string[]).includes(
            normalizeSsNetwork(values.ss_network),
          )
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["ss_network"],
            message: t("validation.ssNetworkInvalid"),
          });
        }
      }
    });
}

export type NodeFormValues = z.infer<ReturnType<typeof nodeFormSchema>>;

/**
 * 出站表单：tag / 协议 / 启用状态。
 *
 * config 是 JSON 文本，复用 `lib/json.ts` 的解析器在对话框里做行号级校验，
 * 不放进 zod（那里拿不到原始文本的定位信息）。
 */
export function outboundFormSchema(t: TFunction) {
  return z.object({
    tag: z
      .string()
      .trim()
      .min(1, t("validation.outboundTagRequired"))
      .regex(OUTBOUND_TAG_PATTERN, t("validation.outboundTagInvalid"))
      .refine(
        (value) => !isReservedOutboundTag(value),
        t("validation.outboundTagReserved"),
      ),
    protocol: z.enum(OUTBOUND_PROTOCOLS),
    enabled: z.boolean(),
  });
}

export type OutboundFormValues = z.infer<
  ReturnType<typeof outboundFormSchema>
>;

/**
 * 端口转发表单：端口先用字符串承接，提交时再转数字。
 *
 * 前端只做「1–65535 + 地址非空」这类基础校验；保留端口、节点/转发端口冲突
 * 以及自连回环都依赖服务器数据，由后端返回带 code 的中文错误，对话框原样透出。
 */
export function forwardFormSchema(t: TFunction) {
  return z.object({
    name: z
      .string()
      .trim()
      .min(1, t("validation.forwardNameRequired"))
      .max(64, t("validation.forwardNameMax")),
    listen_port: requiredIntField(1, 65535, t("validation.portRange")),
    target_host: z
      .string()
      .trim()
      .min(1, t("validation.forwardTargetRequired"))
      .max(255, t("validation.forwardTargetMax")),
    target_port: requiredIntField(1, 65535, t("validation.portRange")),
    enabled: z.boolean(),
    // 只允许后端白名单里的两个值；未知值在表单打开时已回落 native。
    engine: z.enum(FORWARD_ENGINES),
    // 监听协议：tcp / udp / both；不合法组合在表单里已被禁用并回落 tcp。
    protocol: z.enum(PROTOCOL_MODES),
    // 目标必须支持 PROXY protocol v2；只在 TCP + native 下允许。
    proxy_protocol: z.boolean(),
  }).superRefine((values, ctx) => {
    if (
      values.proxy_protocol &&
      !proxyProtocolAvailable(values.protocol, values.engine)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["proxy_protocol"],
        message: t("validation.proxyProtocolTcpOnly"),
      });
    }
  });
}

export type ForwardFormValues = z.infer<ReturnType<typeof forwardFormSchema>>;

/**
 * 用户自助转发：用户只选服务器、目标与协议；入口端口由系统分配，
 * 因此没有 name / listen_port / engine 字段。
 */
export const MY_FORWARD_PROTOCOLS = ["tcp", "both"] as const;

export type MyForwardProtocol = (typeof MY_FORWARD_PROTOCOLS)[number];

export function myForwardFormSchema(t: TFunction) {
  return z.object({
    server_id: z
      .string()
      .trim()
      .min(1, t("validation.selectForwardServer")),
    target_host: z
      .string()
      .trim()
      .min(1, t("validation.forwardTargetRequired"))
      .max(255, t("validation.forwardTargetMax")),
    target_port: requiredIntField(1, 65535, t("validation.portRange")),
    protocol: z.enum(MY_FORWARD_PROTOCOLS),
  });
}

export type MyForwardFormValues = z.infer<
  ReturnType<typeof myForwardFormSchema>
>;

/**
 * 转发链表单：组是动态数组，每组又有自己的成员动态数组。
 *
 * 前端拦「1–6 组、每组 1–8 台、同一服务器不能重复、入口组端口 1–65535
 * （中间跳的端口由后端分配）、目标地址非空、tls 链每组证书」；保留端口、
 * 与节点 / 独立转发 / 其它链成员的端口冲突、自连回环仍由后端返回带 code 的
 * 错误，对话框用 `errorText` 原样透出。
 *
 * 错误挂载层级：
 * - 组数越界 → `groups` 根；
 * - 组内成员数越界 → `groups[i].members` 根；
 * - 同组重复 → 后出现的那个 `groups[i].members[j].server_id`；
 * - 跨组重复 → 后出现的那个 `groups[i].members[j].server_id`；
 * - tls 缺证书 → 该组自己的 `groups[i].cert_id`（不落 root）；
 * - tls + UDP 协议 / 组数不足 → `protocol` / `groups` 根；
 * - 端口 / 服务器必填 → 对应字段本身。
 */
export function chainFormSchema(t: TFunction) {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(1, t("validation.chainNameRequired"))
        .max(64, t("validation.chainNameMax")),
      target_host: z
        .string()
        .trim()
        .min(1, t("validation.chainTargetRequired"))
        .max(255, t("validation.chainTargetMax")),
      target_port: requiredIntField(1, 65535, t("validation.portRange")),
      enabled: z.boolean(),
      // 整条链共用一个引擎；链的白名单比独立转发多一个实验性的 tunnel。
      engine: z.enum(CHAIN_ENGINES),
      // 监听协议：tcp / udp / both；realm 禁用仅 UDP，tls 禁用 UDP 两种。
      protocol: z.enum(PROTOCOL_MODES),
      // 只作用于最后一跳；只允许 TCP + native。
      proxy_protocol: z.boolean(),
      // 跳间加密：none（缺省）/ tls；tls 的前置条件在 superRefine 里查。
      transport: z.enum(CHAIN_TRANSPORTS),
      // 隧道加密：tls（缺省）/ noise，仅 engine=tunnel 时显示并提交。
      tunnel_security: z.enum(TUNNEL_SECURITY_MODES),
      groups: z.array(
        z.object({
          kind: z.enum(["single", "group"]),
          name: z
            .string()
            .trim()
            .max(64, t("validation.chainGroupNameMax")),
          strategy: z.enum(CHAIN_STRATEGIES),
          // 仅 tls 链的 seq >= 1 组必填；入口组提交时会被省略。
          cert_id: z.string(),
          // 入口组对外端口：隐藏字段，编辑时原样带回；空串 = 未设置。
          public_port: z.string(),
          // 这一跳是否使用成员服务器的内网地址；默认 false。
          use_internal_address: z.boolean(),
          members: z.array(
            z.object({
              server_id: z
                .string()
                .min(1, t("validation.chainHopServerRequired")),
              // 入口组（seq 0）在 superRefine 里校验；中间跳（seq ≥ 1）的端口
              // 由后端自动分配，不校验也不提交，避免历史脏数据卡住保存。
              listen_port: z.string(),
              // 加权策略的成员权重；只在「加权 + 多成员组」时渲染与校验。
              weight: z.string(),
            }),
          ),
        }),
      ),
    })
    .superRefine((values, ctx) => {
      // UI 约定：显式「分组」至少 2 台；1 台应选「单节点」。
      values.groups.forEach((group, index) => {
        if (group.kind === "group" && group.members.length < 2) {
          ctx.addIssue({
            code: "custom",
            path: ["groups", index, "members"],
            message: t("validation.chainGroupMinMembers"),
          });
        }
        // 入口组仍然手填端口；中间跳的端口由后端分配，不校验也不提交。
        if (portFieldVisible(index)) {
          group.members.forEach((member, memberIndex) => {
            const raw = member.listen_port.trim();
            const port = Number(raw);
            if (/^\d+$/.test(raw) && port >= 1 && port <= 65535) return;
            ctx.addIssue({
              code: "custom",
              path: ["groups", index, "members", memberIndex, "listen_port"],
              message: t("validation.portRange"),
            });
          });
        }
        // 加权 + 多成员组：成员权重必须是 1–100 的整数；单成员组不渲染也不校验。
        if (weightFieldVisible(group.strategy, group.members.length)) {
          group.members.forEach((member, memberIndex) => {
            if (parseWeight(member.weight) !== null) return;
            ctx.addIssue({
              code: "custom",
              path: ["groups", index, "members", memberIndex, "weight"],
              message: t("validation.chainMemberWeight"),
            });
          });
        }
      });
      // 纯规则在 `collectGroupIssues` 里单测；这里只负责翻译文案与错误层级。
      for (const issue of collectGroupIssues(values.groups)) {
        switch (issue.kind) {
          case "group_count":
            ctx.addIssue({
              code: "custom",
              path: ["groups"],
              message: t("validation.chainGroupCount", {
                min: issue.min,
                max: issue.max,
              }),
            });
            break;
          case "member_count":
            ctx.addIssue({
              code: "custom",
              path: ["groups", issue.groupIndex, "members"],
              message: t("validation.chainGroupMemberCount", {
                seq: issue.groupIndex + 1,
                min: issue.min,
                max: issue.max,
              }),
            });
            break;
          case "member_duplicate":
            ctx.addIssue({
              code: "custom",
              path: [
                "groups",
                issue.groupIndex,
                "members",
                issue.memberIndex,
                "server_id",
              ],
              message: t("validation.chainMemberDuplicate"),
            });
            break;
          case "server_duplicate":
            ctx.addIssue({
              code: "custom",
              path: [
                "groups",
                issue.groupIndex,
                "members",
                issue.memberIndex,
                "server_id",
              ],
              message: t("validation.chainServerDuplicate", {
                seq: issue.firstGroupIndex + 1,
              }),
            });
            break;
        }
      }

      // tunnel 只支持 2 跳、每组 1 台：都挂到具体字段，不落到表单 root。
      for (const issue of tunnelIssues(values.engine, values.groups)) {
        switch (issue.kind) {
          case "group_count":
            ctx.addIssue({
              code: "custom",
              path: ["groups"],
              message: t("validation.chainTunnelTwoHops", {
                count: issue.count,
              }),
            });
            break;
          case "member_count":
            ctx.addIssue({
              code: "custom",
              path: ["groups", issue.groupIndex, "members"],
              message: t("validation.chainTunnelSingleMember", {
                seq: issue.groupIndex + 1,
                count: issue.count,
              }),
            });
            break;
        }
      }

      if (
        values.proxy_protocol &&
        !proxyProtocolAvailable(values.protocol, values.engine)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["proxy_protocol"],
          message: t("validation.proxyProtocolTcpOnly"),
        });
      }

      // nftables 的 DNAT 一次只能选一个目标：非入口组必须单成员。
      for (const groupIndex of nftablesMultiMemberGroups(
        values.engine,
        values.groups,
      )) {
        ctx.addIssue({
          code: "custom",
          path: ["groups", groupIndex, "members"],
          message: t("validation.chainNftablesMultiMembers"),
        });
      }

      // 加密规则同样先由纯函数产出 issue，再挂到对应字段：
      // 缺证书挂到该组自己的 cert_id，不走 root，避免对话框只弹一条总错误。
      for (const issue of validateTls(values)) {
        switch (issue.kind) {
          case "group_count":
            ctx.addIssue({
              code: "custom",
              path: ["groups"],
              message: t("validation.chainTlsMinGroups"),
            });
            break;
          case "udp_conflict":
            ctx.addIssue({
              code: "custom",
              path: ["protocol"],
              message: t("validation.chainTlsUdpConflict"),
            });
            break;
          case "cert_forbidden":
            ctx.addIssue({
              code: "custom",
              path: ["groups", issue.groupSeq, "cert_id"],
              message: t("validation.chainTlsEntryCertForbidden"),
            });
            break;
          case "cert_missing":
            ctx.addIssue({
              code: "custom",
              path: ["groups", issue.groupSeq, "cert_id"],
              message: t("validation.chainTlsCertRequired"),
            });
            break;
        }
      }
    });
}

export type ChainFormValues = z.infer<ReturnType<typeof chainFormSchema>>;

/**
 * 路由规则表单：三个匹配条件至少填一个，否则规则会吞掉所有流量。
 *
 * 空字符串在提交时统一转成 null；入站下拉的「不限」用对话框内的哨兵值承接。
 */
export function routingRuleFormSchema(t: TFunction) {
  return z
    .object({
      inbound_tag: z.string(),
      domain: z.string(),
      ip: z.string(),
      outbound_tag: z.string(),
      enabled: z.boolean(),
    })
    .superRefine((values, ctx) => {
      const hasInbound =
        values.inbound_tag.trim() !== "" &&
        values.inbound_tag !== ANY_INBOUND_TAG;
      if (!hasInbound && !values.domain.trim() && !values.ip.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["domain"],
          message: t("validation.routingConditionRequired"),
        });
      }
    });
}

export type RoutingRuleFormValues = z.infer<
  ReturnType<typeof routingRuleFormSchema>
>;

/**
 * 规则模板表单：多行文本在校验与提交时都按行拆分、trim、去空行。
 *
 * 规则与后端保持一致：非空、每条 1–200 字符、最后一条以大写 `MATCH` 开头。
 * 错误挂在 `rules_text` 上，由对话框内联展示。
 */
export function ruleTemplateFormSchema(t: TFunction) {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(1, t("validation.ruleTemplateNameRequired")),
      description: z.string(),
      rules_text: z.string(),
      is_default: z.boolean(),
    })
    .superRefine((values, ctx) => {
      const rules = parseRuleLines(values.rules_text);

      if (rules.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["rules_text"],
          message: t("validation.rulesRequired"),
        });
        return;
      }

      const tooLongLine = findFirstOverlongRuleLine(values.rules_text);
      if (tooLongLine !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["rules_text"],
          message: t("validation.ruleLineMax", {
            line: tooLongLine,
            max: RULE_LINE_MAX_LENGTH,
          }),
        });
        return;
      }

      if (!rules[rules.length - 1].startsWith("MATCH")) {
        ctx.addIssue({
          code: "custom",
          path: ["rules_text"],
          message: t("validation.rulesLastMatch"),
        });
      }
    });
}

export type RuleTemplateFormValues = z.infer<
  ReturnType<typeof ruleTemplateFormSchema>
>;

/**
 * 证书上传的前端基础校验：只看 PEM 头，真正的解析（含私钥匹配）以后端为准。
 * 后端的中文错误会原样透出到表单。
 */
export function certificateFormSchema(t: TFunction) {
  return z.object({
    name: z
      .string()
      .trim()
      .min(1, t("validation.certNameRequired"))
      .max(64, t("validation.certNameMax")),
    cert_pem: z
      .string()
      .trim()
      .min(1, t("validation.certPemRequired"))
      .refine(
        (value) => value.includes("-----BEGIN CERTIFICATE-----"),
        t("validation.certPemInvalid"),
      ),
    key_pem: z
      .string()
      .trim()
      .min(1, t("validation.keyPemRequired"))
      .refine(
        (value) => value.includes("-----BEGIN"),
        t("validation.keyPemInvalid"),
      ),
  });
}

export type CertificateFormValues = z.infer<
  ReturnType<typeof certificateFormSchema>
>;
