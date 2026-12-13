/**
 * 字节数值 → 展示文本的纯函数，不依赖 i18n / React。
 *
 * `format.ts::formatBytes` 负责 null（不限）与「0 = 不限」这类业务语义；
 * 这里只格式化一个已知的有限数字，供纯逻辑模块（如链路拓扑）直接复用，
 * 避免 `node --test` 去解析 tsconfig 的 `@/i18n` 别名。
 */
const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

function scaledDigits(scaled: number): number {
  return scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
}

function scaledText(absolute: number, exponent: number): string {
  const scaled = absolute / 1024 ** exponent;
  const fixed = scaled.toFixed(scaledDigits(scaled));
  return fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
}

/**
 * 1024 进制；0 显示 `0 B`，负数带 `-` 前缀。调用方需先保证是有限数。
 *
 * 四舍五入可能把 1023.6 KB 显示成 `1024 KB`：这不是合法的进位，应该在
 * 显示层再进一位成 `1 MB`。修正是逐级向前的，所以 `1024 GB → 1 TB` 这类
 * 边界同样成立；PB 是最大单位，到顶后保留 `1024 PB`。
 */
export function formatByteValue(value: number): string {
  const negative = value < 0;
  const absolute = Math.abs(value);
  const sign = negative ? "-" : "";

  const rounded = Math.round(absolute);
  if (rounded < 1024) {
    return `${sign}${rounded} B`;
  }

  let exponent = Math.min(
    Math.floor(Math.log(rounded) / Math.log(1024)),
    UNITS.length - 1,
  );
  let text = scaledText(absolute, exponent);
  // toFixed 之后可能恰好是 1024（例如 1 MiB - 1 B 以 KB 计为 1023.999）：
  // 继续进位到下一单位，绝不输出 `1024 KB` / `1024 GB`。
  while (
    exponent < UNITS.length - 1 &&
    Number(text) >= 1024
  ) {
    exponent += 1;
    text = scaledText(absolute, exponent);
  }

  return `${sign}${text} ${UNITS[exponent]}`;
}
