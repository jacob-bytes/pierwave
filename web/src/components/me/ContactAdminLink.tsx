import { Fragment } from "react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { usePublicSite } from "@/lib/queries";
import { normalizeSiteContact } from "@/lib/publicSite";
import { useI18n } from "@/i18n";

/**
 * i18n 文案里代表「联系管理员」的占位符。
 *
 * 整句保留在词典里（中英各自通顺），渲染时只把 `{contact}` 换成共享组件，
 * 避免为每个句子拆成 prefix/suffix 两个键。
 */
export const CONTACT_ADMIN_TOKEN = "{contact}";

export interface ContactAdminLinkProps {
  /**
   * 链接文案。默认「联系管理员 / Contact an administrator」；
   * 嵌在「请联系…」「Contact …」这类句子中间时传「管理员 / an administrator」，
   * 避免重复动词。
   */
  label?: ReactNode;
  className?: string;
}

/**
 * 用户端统一的「联系管理员」入口。
 *
 * 数据来自公开端点 `GET /api/v1/public/site`，无需登录；优先级
 * Telegram > 链接 > 邮箱，多个方式并存时 `title` 列出全部。
 *
 * 未配置、加载中、接口尚未上线（404）都退回纯文本，**不渲染 `<a>`**，
 * 因此不会出现点了没反应的死链。`contact_note` 作为附注跟在链接后面。
 */
export function ContactAdminLink({
  label,
  className,
}: ContactAdminLinkProps) {
  const { t, locale } = useI18n();
  const site = usePublicSite();
  const fallback = label ?? t("me.contactAdmin.link");
  const contact = normalizeSiteContact(site.data?.contact);
  const primary = contact.primary;

  // 首次加载 / 请求失败 / 管理员没配置任何方式：只给文本。
  if (site.isPending || site.isError || primary === null) {
    return (
      <span data-slot="contact-admin-fallback" data-contact-kind="none">
        {fallback}
      </span>
    );
  }

  const titleLines = contact.methods.map(
    (method) =>
      `${t(`me.contactAdmin.${method.kind}`)}: ${method.display}`,
  );
  if (contact.note) {
    titleLines.push(`${t("me.contactAdmin.note")}: ${contact.note}`);
  }

  return (
    <>
      <a
        data-slot="contact-admin-link"
        data-contact-kind={primary.kind}
        href={primary.href}
        target="_blank"
        rel="noreferrer"
        title={titleLines.join("\n")}
        className={cn(
          "font-medium text-current underline decoration-current/40 underline-offset-4 transition-colors",
          "hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          className,
        )}
      >
        {fallback}
      </a>
      {contact.note ? (
        <span
          data-slot="contact-admin-note"
          className="text-muted-foreground"
        >
          {locale === "zh-CN" ? `（${contact.note}）` : ` (${contact.note})`}
        </span>
      ) : null}
    </>
  );
}

/**
 * 把词典里的整句渲染成节点：`{contact}` 换成 `ContactAdminLink`。
 *
 * 句子里的连接词（「请…」「Ask …」）留在原文里，所以中文显示
 * 「请联系管理员」、英文显示「Ask an administrator」，未配置联系方式时
 * 只是少了链接，句子仍然通顺。
 */
export function ContactAdminText({ text }: { text: string }) {
  const { t } = useI18n();
  const parts = text.split(CONTACT_ADMIN_TOKEN);
  if (parts.length === 1) return <>{text}</>;

  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 ? (
            <ContactAdminLink label={t("me.contactAdmin.inline")} />
          ) : null}
        </Fragment>
      ))}
    </>
  );
}
