/**
 * 公开状态卡副行的 OS 角标识别。
 *
 * 纯逻辑：只吃 `os_name` / `os_version`，不依赖 React / DOM / i18n，
 * 方便 `node --test` 覆盖大小写、空值与未知发行版。
 *
 * 只做大小写不敏感的整词匹配，不根据版本号猜「看起来像」的发行版：
 * 认不出就返回 `unknown`，由组件画中性图标，绝不编造品牌。
 */

/** 能画出来的发行版标识；`unknown` 是兜底，不是品牌。 */
export type OsBrandKind =
  | "ubuntu"
  | "debian"
  | "alpine"
  | "arch"
  | "centos"
  | "rocky"
  | "alma"
  | "fedora"
  | "opensuse"
  | "redhat"
  | "windows"
  | "macos"
  | "unknown";

export interface OsBrand {
  kind: OsBrandKind;
  /**
   * 品牌主色（hex）。只在 SVG 内部使用，不写成全局 CSS token，
   * 也不影响卡片其余配色。`unknown` 为 null。
   */
  color: string | null;
  /**
   * 「品牌色圆形 + 首字母」那一类的字母；Ubuntu / Debian / Alpine /
   * Arch / Windows / macOS 没有首字母，为 null。
   */
  initial: string | null;
}

/** 识别只需要这两个字段；`PublicStatusServer` 可以直接传进来。 */
export interface OsNameFields {
  os_name?: string | null;
  os_version?: string | null;
}

interface OsBrandDefinition extends OsBrand {
  /** 对 `os_name + os_version` 的小写串做整词匹配。 */
  match: RegExp;
}

/**
 * 顺序即优先级。名称之间互不包含，但保留固定顺序让结果可复现；
 * 新增发行版时只加一行，不要在组件里再写一套 if。
 */
const OS_BRANDS: readonly OsBrandDefinition[] = [
  { kind: "ubuntu", color: "#E95420", initial: null, match: /\bubuntu\b/ },
  { kind: "debian", color: "#A81D33", initial: null, match: /\bdebian\b/ },
  { kind: "alpine", color: "#0D597F", initial: null, match: /\balpine\b/ },
  { kind: "arch", color: "#1793D1", initial: null, match: /\barch\b/ },
  { kind: "centos", color: "#932279", initial: "C", match: /\bcentos\b/ },
  { kind: "rocky", color: "#10B981", initial: "R", match: /\brocky\b/ },
  { kind: "alma", color: "#0B6E99", initial: "A", match: /\balma(?:linux)?\b/ },
  { kind: "fedora", color: "#51A2DA", initial: "F", match: /\bfedora\b/ },
  { kind: "opensuse", color: "#73BA25", initial: "S", match: /\bopensuse\b|\bleap\b/ },
  { kind: "redhat", color: "#EE0000", initial: "R", match: /\bred hat\b|\brhel\b/ },
  {
    kind: "windows",
    color: "#0078D4",
    initial: null,
    match: /\bwindows\b|\bwin32\b/,
  },
  {
    kind: "macos",
    color: "#6E6E73",
    initial: null,
    match: /\bmacos\b|\bmac os\b|\bos x\b|\bdarwin\b/,
  },
];

const UNKNOWN_BRAND: OsBrand = {
  kind: "unknown",
  color: null,
  initial: null,
};

/**
 * `os_name` / `os_version` → 品牌。
 *
 * - 大小写不敏感（`Debian GNU/Linux` / `debian` 一样）；
 * - 版本号也参与匹配：`os_name` 只有 `Linux`、版本写 `Ubuntu 22.04` 时仍能识别；
 * - 空串、纯空白、非字符串、未知发行版（NixOS / Gentoo …）一律 `unknown`。
 */
export function osBrand(fields: OsNameFields): OsBrand {
  const name = typeof fields.os_name === "string" ? fields.os_name : "";
  const version =
    typeof fields.os_version === "string" ? fields.os_version : "";
  const haystack = `${name} ${version}`.trim().toLowerCase();

  for (const brand of OS_BRANDS) {
    if (brand.match.test(haystack)) {
      return {
        kind: brand.kind,
        color: brand.color,
        initial: brand.initial,
      };
    }
  }

  return { ...UNKNOWN_BRAND };
}
