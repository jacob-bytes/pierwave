import { useRef } from "react";
import { toast } from "sonner";
import { CopyIcon, DownloadIcon } from "lucide-react";
import { QRCodeCanvas, QRCodeSVG } from "qrcode.react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { copyText } from "@/lib/clipboard";
import { subscriptionQrFilename } from "@/lib/subscriptionQr";
import type { SubscriptionFormat } from "@/lib/subscriptionFormats";
import { t } from "@/i18n";

interface SubscriptionQrDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string;
  url: string;
  /**
   * 传入时提供「下载 PNG」：文件名带格式，避免多份订阅互相覆盖。
   * 管理端订阅页不传，保持原有「复制链接」行为。
   */
  format?: SubscriptionFormat;
}

/**
 * 订阅二维码：深色界面里保持白底黑码，纠错级别 Q（25%），
 * 四周留 4 个模块的静区，保证手机在暗色背景下也能扫。
 *
 * 界面上是矢量 SVG；下载另挂一块隐藏 canvas（白色底 + 512px）。
 * canvas 不能直接吃 CSS 变量，所以导出用固定的黑白，而不是主题色。
 */
export function SubscriptionQrDialog({
  open,
  onOpenChange,
  username,
  url,
  format,
}: SubscriptionQrDialogProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  async function handleCopy() {
    if (await copyText(url)) {
      toast.success(t("subscriptions.qr.copied"));
    } else {
      toast.error(t("subscriptions.qr.copyError"));
    }
  }

  function handleDownload() {
    if (!format) return;
    const canvas = canvasRef.current;
    if (!canvas) {
      toast.error(t("me.subscription.qrDownloadError"));
      return;
    }
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          toast.error(t("me.subscription.qrDownloadError"));
          return;
        }
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = subscriptionQrFilename(username, format);
        anchor.rel = "noopener";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
        toast.success(t("me.subscription.qrDownloaded"));
      }, "image/png");
    } catch {
      toast.error(t("me.subscription.qrDownloadError"));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("subscriptions.qr.title")}</DialogTitle>
          <DialogDescription>
            {t("subscriptions.qr.desc", { username })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex w-full min-w-0 flex-col items-center gap-3">
          <div className="rounded-lg bg-qr p-3 ring-1 ring-border">
            <QRCodeSVG
              value={url}
              size={208}
              level="Q"
              marginSize={4}
              bgColor="var(--qr-background)"
              fgColor="var(--qr-foreground)"
              title={t("subscriptions.qr.imageTitle", { username })}
            />
          </div>
          <code
            className="w-full min-w-0 max-w-full truncate rounded-md bg-muted px-2 py-1.5 text-center font-mono type-micro text-muted-foreground"
            title={url}
          >
            {url}
          </code>
        </div>

        {format ? (
          <QRCodeCanvas
            ref={canvasRef}
            value={url}
            size={512}
            level="Q"
            marginSize={4}
            bgColor="#ffffff"
            fgColor="#000000"
            aria-hidden="true"
            className="hidden"
          />
        ) : null}

        <DialogFooter showCloseButton className="flex-wrap">
          {format ? (
            <Button
              data-slot="subscription-qr-download"
              variant="outline"
              onClick={handleDownload}
            >
              <DownloadIcon className="size-3.5" aria-hidden="true" />
              {t("me.subscription.qrDownload")}
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void handleCopy()}>
            <CopyIcon className="size-3.5" aria-hidden="true" />
            {t("subscriptions.qr.copyLink")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
