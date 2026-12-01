/** 四态色板：active=primary / expired=warning / exhausted=destructive / disabled=muted。 */
export const statusToneClasses = {
  primary: "bg-primary/10 text-primary",
  warning: "bg-warning/10 text-warning",
  // 5% 底色：`text-destructive` 在 10% 同色底上只有 4.35 / 4.26:1，
  // 不满足 11–12px 徽章文字的 4.5:1；5% 底实测 4.56 / 4.60:1。
  destructive: "bg-destructive/5 text-destructive",
  muted: "bg-muted text-muted-foreground",
} as const;

export type PackageStatusTone = keyof typeof statusToneClasses;
