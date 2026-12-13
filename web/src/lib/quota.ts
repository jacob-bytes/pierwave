/**
 * 额度（GB ↔ 字节）的纯换算，不依赖 i18n / React。
 *
 * `format.ts` 继续作为业务入口 re-export 这些函数，既有的 `@/lib/format`
 * 引用无需改动；单独拆文件是为了让 `node --test` 能直接覆盖精度边界。
 */

export const BYTES_PER_GB = 1024 ** 3;

/**
 * 表单最多展示 12 位小数：1 字节 ≈ 9.31e-10 GB，12 位足以精确回填任意
 * 字节数。真实额度通常落在 1–3 位小数，`bytesToGbInput` 会取能还原原值的
 * 最短表示，不会给整数加 `.00`。
 */
const MAX_INPUT_DECIMALS = 12;

function trimFraction(text: string): string {
  return text.includes(".")
    ? text.replace(/0+$/, "").replace(/\.$/, "")
    : text;
}

/** GB → 字节；保留 Math.round，避免浮点误差把 0.1 GB 变成少 1 字节。 */
export function gbToBytes(gb: number): number {
  return Math.round(gb * BYTES_PER_GB);
}

export function bytesToGb(bytes: number | null | undefined): number | null {
  if (bytes === null || bytes === undefined) return null;
  return bytes / BYTES_PER_GB;
}

/**
 * 表单里的 GB 初始值；null → 空串（= 不限），0 → `"0"`（显式 0，不是空）。
 *
 * 旧实现固定 `toFixed(2)`，0.004 GB 会回填成 `"0"`，保存时被当成显式 0；
 * 管理员以为额度没变，实际语义已经变了。这里选择能**精确还原原字节数**的
 * 最短小数（最多 12 位），小额度不会再消失，也不会在未编辑时改写额度。
 */
export function bytesToGbInput(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  if (!Number.isFinite(bytes)) return "";
  const target = Math.round(bytes);
  const gb = target / BYTES_PER_GB;
  if (Number.isInteger(gb)) return String(gb);

  for (let digits = 1; digits <= MAX_INPUT_DECIMALS; digits += 1) {
    const text = trimFraction(gb.toFixed(digits));
    if (gbToBytes(Number(text)) === target) return text;
  }
  return trimFraction(gb.toFixed(MAX_INPUT_DECIMALS));
}

/**
 * 空串 → null（不限 / 继承），其余转 bytes。
 *
 * 非有限数 / 负数返回 null 由调用方 schema 拦截；这里不把非法输入硬转成
 * 0，避免「输错一位」静默变成显式 0。调用前应由 zod 校验。
 */
export function parseGbInput(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return gbToBytes(parsed);
}

/** 有效额度：空串 = 不限；否则必须能换成至少 1 字节。 */
export function isValidQuotaGbInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 && gbToBytes(parsed) >= 1;
}

/**
 * 套餐实例覆写允许 `0 = 显式不限`，但正数仍必须至少 1 字节；正数被
 * 四舍五入成 0 字节会静默改变语义，按非法处理。
 */
export function isValidQuotaOverrideGbInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return false;
  return parsed === 0 || gbToBytes(parsed) >= 1;
}
