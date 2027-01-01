/**
 * 四态色板：active=primary / expired=warning / exhausted=destructive / disabled=muted。
 *
 * 亮色下正向状态（active / paid / fulfilled）用 5% 绿色浅底，蓝色只留给交互与
 * 数据；5% 而不是 10% 是为了让 12px 绿色文字对比度过 4.5:1。暗色保留原来的
 * 品牌蓝胶囊，避免改变暗色基线。
 */
export const statusToneClasses = {
  primary: "bg-success/5 text-success dark:bg-primary/10 dark:text-primary",
  warning: "bg-warning/10 text-warning",
  // 5% 底色：`text-destructive` 在 10% 同色底上只有 4.35 / 4.26:1，
  // 不满足 11–12px 徽章文字的 4.5:1；5% 底实测 4.56 / 4.60:1。
  destructive: "bg-destructive/5 text-destructive",
  muted: "bg-muted text-muted-foreground",
} as const;

export type PackageStatusTone = keyof typeof statusToneClasses;
