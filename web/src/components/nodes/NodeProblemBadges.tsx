import { TriangleAlertIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { ApiError, type Node, type NodeProblem } from "@/lib/api";
import { applyErrorText } from "@/lib/applyErrorText";
import { errorText } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/** REALITY 私钥已有单独徽标，这里不重复渲染。 */
export function visibleNodeProblems(node: Node): NodeProblem[] {
  return (node.problems ?? []).filter(
    (problem) => !problem.code.startsWith("node.reality_private_key_"),
  );
}

function nodeProblemDetail(problem: NodeProblem): string {
  return applyErrorText(
    errorText(
      new ApiError(problem.message, 400, problem.code, problem.params),
      problem.message,
    ),
  );
}

/**
 * 节点会被 apply / 订阅跳过的常驻标记。
 *
 * 旧协议组合、旧 TLS 缺证书等不再只是 apply 时的一次 toast：列表、窄屏
 * 卡片与详情打开前都能看到，且与后端下发 / 订阅的判定同一口径。
 */
export function NodeProblemBadges({ node }: { node: Node }) {
  const { t } = useI18n();
  const problems = visibleNodeProblems(node);
  if (problems.length === 0) return null;
  return (
    <>
      {problems.map((problem, index) => {
        const applyFailed = problem.code === "node.apply_failed";
        const serverName =
          typeof problem.params?.server_name === "string"
            ? problem.params.server_name.trim()
            : "";
        const label =
          problem.code === "node.combo_unsupported"
            ? t("nodes.issues.comboUnsupported")
            : problem.code === "node.cert_required" ||
                problem.code === "node.cert_not_found"
              ? t("nodes.issues.tlsCertMissing")
              : applyFailed
                ? serverName
                  ? t("nodes.issues.applyFailedWithServer", {
                      server: serverName,
                    })
                  : t("nodes.issues.applyFailed")
                : t("nodes.issues.problemSkipped");
        return (
          <Badge
            key={`${problem.code}-${index}`}
            variant="outline"
            data-slot="node-problem"
            data-problem={problem.code}
            title={nodeProblemDetail(problem)}
            aria-label={label}
            className={cn(
              "h-5 shrink-0 gap-1 px-1.5 type-micro font-normal",
              applyFailed
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : "border-warning/40 bg-warning/10 text-warning",
            )}
          >
            <TriangleAlertIcon className="size-3" aria-hidden="true" />
            {label}
          </Badge>
        );
      })}
    </>
  );
}
