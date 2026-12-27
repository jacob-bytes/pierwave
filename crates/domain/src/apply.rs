//! Agent `ApplyResult` 的结构化解析。
//!
//! Agent 落受管文件走两阶段提交：提交阶段失败时，**失败点之前**的文件已经
//! rename 生效，不能伪装成「整体失败」。线协议里 `ApplyResult.error` 只是
//! 字符串，所以 Agent 用稳定的文本契约把结论带上来：
//!
//! ```text
//! [agent.apply_files.partial] 受管文件部分生效（partial success），阶段: {stage}；\
//! 已生效 {n}/{total}: {p1}, {p2}；其余文件未生效、临时文件已清理；失败原因: {cause}
//! ```
//!
//! 主控在落库前用 [`ApplyReport::from_result`] 解析：识别标记、抽出阶段与
//! 已生效路径，存成结构化字段。**其它错误不解析、不改写**，原文照旧展示。

use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};

use crate::models::Node;

/// Agent 上报「部分成功」时使用的稳定标记（文本契约，主控与 Agent 共用）。
pub const PARTIAL_MARKER: &str = "[agent.apply_files.partial]";

/// 受管文件错误标记的公共前缀：`[agent.apply_files.{code}]`。
pub const ERROR_MARKER_PREFIX: &str = "[agent.apply_files.";

/// 最近一次 `ApplyResult` 的结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyStatus {
    /// Agent 成功收敛到期望态。
    Ok,
    /// 受管文件部分生效：有文件已经对线上生效，也有文件没生效。
    Partial,
    /// 整体失败；没有任何受管文件生效。
    Failed,
}

impl ApplyStatus {
    /// 落库用的稳定字符串（`servers.apply_status`）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Partial => "partial",
            Self::Failed => "failed",
        }
    }

    /// 读库：非法/未知值返回 `None`，由调用方按「从未上报」处理。
    pub fn from_db(raw: &str) -> Option<Self> {
        match raw {
            "ok" => Some(Self::Ok),
            "partial" => Some(Self::Partial),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// 部分成功的结构化详情（落库为 JSON，随服务器详情返回）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PartialApply {
    /// Agent 报告的失败阶段，如 `写临时文件 / write-temp`、`提交 rename / commit`。
    /// 缺字段时为空串。
    #[serde(default)]
    pub stage: String,
    /// 已经 rename 生效的目标文件（按提交顺序）。
    #[serde(default)]
    pub effective: Vec<String>,
    /// 本轮期望落盘的文件总数。
    #[serde(default)]
    pub total: usize,
}

impl PartialApply {
    /// 已生效文件数。**不落库**：永远等于 `effective.len()`，避免两份数据打架。
    pub fn effective_count(&self) -> usize {
        self.effective.len()
    }

    /// 结构是否可信：至少有一个已生效路径。Agent 的契约保证 partial 时非空，
    /// 但解析是纯文本输入，调用方可以用它决定是否展示。
    pub fn is_meaningful(&self) -> bool {
        !self.effective.is_empty()
    }
}

/// 手工序列化：`effective_count` 是派生值，序列化时现算，保证与 `effective`
/// 永远一致；API 消费者不用自己数数组长度。
impl Serialize for PartialApply {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("PartialApply", 4)?;
        state.serialize_field("stage", &self.stage)?;
        state.serialize_field("effective", &self.effective)?;
        state.serialize_field("effective_count", &self.effective.len())?;
        state.serialize_field("total", &self.total)?;
        state.end()
    }
}

/// 一次 `ApplyResult` 的结构化视图：直接交给仓储落库。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyReport {
    pub status: ApplyStatus,
    /// Agent 上报的配置版本（`ApplyResult.version`）。
    pub version: i64,
    /// 错误原文；成功时为 `None`。非 partial 错误**原样保留**，不做改写。
    pub error: Option<String>,
    /// 仅 `status == Partial` 时有值。
    pub partial: Option<PartialApply>,
}

impl ApplyReport {
    /// 把线协议里的 `(version, ok, error)` 归一化。
    ///
    /// `ok == true` 时不解析错误文本：即使旧 Agent 带着历史错误串上报成功，
    /// 也不能把成功的服务器标成 partial。
    pub fn from_result(version: i64, ok: bool, error: Option<&str>) -> Self {
        let error = error
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string);
        if ok {
            return Self {
                status: ApplyStatus::Ok,
                version,
                error: None,
                partial: None,
            };
        }
        let partial = error.as_deref().and_then(parse_partial);
        let status = if partial.is_some() {
            ApplyStatus::Partial
        } else {
            ApplyStatus::Failed
        };
        Self {
            status,
            version,
            error,
            partial,
        }
    }
}

/// Agent 在回滚前发出的早期失败标记（见 docs/APPLY-STATUS.md）。
///
/// 同一 `(server_id, version)` 的早期失败先让写请求返回 502；回滚完成后的
/// 最终失败是同一版本的补充信息，只能更新库里的详情，不能再次触发审计、
/// 通知或自动重试计数。
pub const EARLY_FAILURE_MARKER: &str = "[agent.apply.early]";

/// 一条 `ApplyResult` 相对库里已有结果应该怎么处理。
///
/// * `Apply`：首次结果或更新版本——整体覆盖并广播事件；
/// * `MergeDetail`：同一版本的更完整失败详情——只补库，不广播；
/// * `Ignore`：旧版本迟到结果 / 重复结果 / 倒退结果——完全忽略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyReportDecision {
    Apply,
    MergeDetail,
    Ignore,
}

fn is_early_failure(error: Option<&str>) -> bool {
    error
        .map(str::trim_start)
        .is_some_and(|text| text.starts_with(EARLY_FAILURE_MARKER))
}

/// 同一版本失败详情是否比库里已有的更完整。
///
/// 最终结果优先于 `[agent.apply.early]` 早期失败（早期失败不含回滚结论）；
/// 同为最终结果时保留更长的原始错误（不截断、不改写）。完全相同的重复上报
/// 不更新库，避免刷新 `apply_at` 或再次广播。
fn incoming_detail_is_richer(stored_error: Option<&str>, incoming_error: Option<&str>) -> bool {
    let stored_early = is_early_failure(stored_error);
    let incoming_early = is_early_failure(incoming_error);
    if stored_early != incoming_early {
        return !incoming_early;
    }
    incoming_error.map_or(0, str::len) > stored_error.map_or(0, str::len)
}

/// 按 `(server_id, version)` 决定一条 `ApplyResult` 的落库语义。
///
/// 规则：
/// * 新版本（大于库里 `apply_version`）永远覆盖旧版本；
/// * 旧版本迟到结果不覆盖新版本；
/// * 同版本 `ok` 不可被失败结果倒退；已 `ok` 的重复 `ok` 忽略；
/// * 同版本失败：早期失败之后的最终失败只更新更完整的错误详情
///   （[`ApplyReportDecision::MergeDetail`]），重复的同一最终失败忽略；
/// * 同版本先失败后成功视为解决失败（`Apply`）；
/// * 从未上报（`stored_version = None`）按首次结果处理。
pub fn decide_apply_report(
    stored_version: Option<i64>,
    stored_status: Option<&str>,
    stored_error: Option<&str>,
    incoming: &ApplyReport,
) -> ApplyReportDecision {
    let Some(stored_version) = stored_version else {
        return ApplyReportDecision::Apply;
    };
    if incoming.version > stored_version {
        return ApplyReportDecision::Apply;
    }
    if incoming.version < stored_version {
        return ApplyReportDecision::Ignore;
    }

    if incoming.status == ApplyStatus::Ok {
        return if stored_status == Some("ok") {
            ApplyReportDecision::Ignore
        } else {
            ApplyReportDecision::Apply
        };
    }
    if stored_status == Some("ok") {
        // 同版本成功是终态：迟到的失败（或重复的早期失败）不能把它改回失败。
        return ApplyReportDecision::Ignore;
    }
    if !matches!(stored_status, Some("failed") | Some("partial")) {
        // 旧数据里只有 apply_version、没有可读结论（或未知状态）：当作首次
        // 结论处理，必须广播给等待中的写请求，不能静默 MergeDetail。
        return ApplyReportDecision::Apply;
    }
    if incoming_detail_is_richer(stored_error, incoming.error.as_deref()) {
        ApplyReportDecision::MergeDetail
    } else {
        ApplyReportDecision::Ignore
    }
}

/// 从 `ApplyResult.error` 文本中识别被点名的节点。
///
/// 一台服务器的 apply 是整份配置，但失败往往只涉及其中一个节点（例如端口
/// 预检的 `端口 20050 已被占用`）。节点列表不能在 `apply_status = failed`
/// 时给整台服务器的所有节点都加 `node.apply_failed`：只有能从错误文本中
/// 确定对应的节点才标红；无法确定时返回空，由调用方只保留服务器级失败。
///
/// 识别顺序（找到明确的机器可读标识就不再用模糊的节点名）：
/// 1. 端口：`端口 20050` / `port 20050` / `0.0.0.0:20050` / `[::]:20050`；
/// 2. inbound tag：节点显式 tag，或节点没有 tag 时渲染出的 `{server}-{port}-{index}`；
/// 3. 节点名：完整 token（至少 2 个字符，避免单字符误伤）。
///
/// 端口被提到但服务器上没有节点监听该端口（例如 API 入站 10085）时不会
/// 退化成「整台服务器」；这时继续看是否有明确的 tag / 节点名，没有就返回空。
pub fn node_ids_named_by_apply_error(
    server_name: &str,
    nodes: &[&Node],
    error: &str,
) -> Vec<String> {
    if error.trim().is_empty() || nodes.is_empty() {
        return Vec::new();
    }

    let ports = error_ports(error);
    if !ports.is_empty() {
        let matched: Vec<String> = nodes
            .iter()
            .filter(|node| ports.contains(&node.port))
            .map(|node| node.id.clone())
            .collect();
        if !matched.is_empty() {
            return matched;
        }
    }

    let tagged: Vec<String> = nodes
        .iter()
        .enumerate()
        .filter(|(index, node)| {
            let explicit = node.tag.trim();
            (!explicit.is_empty() && contains_identifier(error, explicit))
                || contains_identifier(
                    error,
                    &crate::xray::effective_tag(server_name, *index, node),
                )
        })
        .map(|(_, node)| node.id.clone())
        .collect();
    if !tagged.is_empty() {
        return tagged;
    }

    nodes
        .iter()
        .filter(|node| {
            let name = node.name.trim();
            name.chars().count() >= 2 && contains_identifier(error, name)
        })
        .map(|node| node.id.clone())
        .collect()
}

/// 一个标识（tag / 节点名）必须完整出现，不能是另一个更长标识的子串。
fn contains_identifier(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let boundary =
        |ch: Option<char>| ch.is_none_or(|ch| !(ch.is_alphanumeric() || ch == '-' || ch == '_'));
    let mut from = 0;
    while let Some(offset) = haystack[from..].find(needle) {
        let start = from + offset;
        let end = start + needle.len();
        if boundary(haystack[..start].chars().next_back())
            && boundary(haystack[end..].chars().next())
        {
            return true;
        }
        from = start + 1;
        while from < haystack.len() && !haystack.is_char_boundary(from) {
            from += 1;
        }
    }
    false
}

/// 从错误文本里取出可能指代节点监听的端口。
fn error_ports(error: &str) -> Vec<i64> {
    let mut ports: Vec<i64> = Vec::new();
    let mut push = |port: i64| {
        if (1..=65535).contains(&port) && !ports.contains(&port) {
            ports.push(port);
        }
    };

    // `端口 20050` / `端口：20050`。非数字开头（如「端口预检」）自然跳过。
    for (index, _) in error.match_indices("端口") {
        let rest = error[index + "端口".len()..].trim_start_matches(|ch: char| {
            ch.is_whitespace() || matches!(ch, ':' | '：' | '=' | '#' | '号')
        });
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if let Ok(port) = digits.parse::<i64>() {
            push(port);
        }
    }

    // `port 20050` / `port: 20050`（大小写不敏感；`port_preflight` 不会命中）。
    let lower = error.to_ascii_lowercase();
    for (index, _) in lower.match_indices("port") {
        if error[..index]
            .chars()
            .next_back()
            .is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        {
            continue;
        }
        let rest = error[index + "port".len()..].trim_start_matches(|ch: char| {
            ch.is_whitespace() || matches!(ch, ':' | '：' | '=' | '#' | ' ')
        });
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if let Ok(port) = digits.parse::<i64>() {
            push(port);
        }
    }

    // 地址尾部的 `:20050`：`0.0.0.0:20050`、`[::]:20050`。
    // 只认看起来像 endpoint 的前缀，避免把时间 `12:30` 当成端口 30。
    for (index, _) in error.match_indices(':') {
        let rest = &error[index + 1..];
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() || digits.len() > 5 {
            continue;
        }
        if rest[digits.len()..]
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        {
            continue;
        }
        let before = &error[..index];
        let token = before
            .rsplit(|ch: char| {
                ch.is_whitespace()
                    || matches!(
                        ch,
                        '(' | '（' | ',' | '，' | ';' | '；' | '|' | '"' | '\'' | '`'
                    )
            })
            .next()
            .unwrap_or("");
        let endpoint_like = token.is_empty()
            || token.ends_with(']')
            || token.contains('.')
            || token.chars().any(|ch| ch.is_ascii_alphabetic());
        if !endpoint_like {
            continue;
        }
        if let Ok(port) = digits.parse::<i64>() {
            push(port);
        }
    }

    ports
}

/// 跳过横向空白（空格 / tab），返回新的字节下标。
fn skip_horizontal_ws(text: &str, mut index: usize) -> usize {
    let bytes = text.as_bytes();
    while index < bytes.len() && (bytes[index] == b' ' || bytes[index] == b'\t') {
        index += 1;
    }
    index
}

/// 在 `text[from..]` 里找双语协议标签 `阶段 / stage:`（`stage` 大小写不敏感，
/// `/` 两侧与冒号前允许横向空白）。返回 `(标签起始, 冒号之后)` 的字节下标。
/// 普通 `阶段: ...`（例如 partial 结果里的字段）不会被匹配。
fn find_stage_label(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut search = from;
    while let Some(rel) = text[search..].find("阶段") {
        let start = search + rel;
        let mut i = start + "阶段".len();
        i = skip_horizontal_ws(text, i);
        if i < text.len() && text[i..].starts_with('/') {
            i = skip_horizontal_ws(text, i + 1);
            if i + 5 <= text.len() && text[i..i + 5].eq_ignore_ascii_case("stage") {
                i = skip_horizontal_ws(text, i + 5);
                if text[i..].starts_with(':') {
                    return Some((start, i + 1));
                }
                if text[i..].starts_with('：') {
                    return Some((start, i + '：'.len_utf8()));
                }
            }
        }
        search = start + "阶段".len();
    }
    None
}

/// 在 `text[from..]` 里找双语协议标签 `原因 / reason:`。返回
/// `(标签起始, 冒号之后)` 的字节下标。
fn find_reason_label(text: &str, from: usize) -> Option<(usize, usize)> {
    let mut search = from;
    while let Some(rel) = text[search..].find("原因") {
        let start = search + rel;
        let mut i = start + "原因".len();
        i = skip_horizontal_ws(text, i);
        if i < text.len() && text[i..].starts_with('/') {
            i = skip_horizontal_ws(text, i + 1);
            if i + 6 <= text.len() && text[i..i + 6].eq_ignore_ascii_case("reason") {
                i = skip_horizontal_ws(text, i + 6);
                if text[i..].starts_with(':') {
                    return Some((start, i + 1));
                }
                if text[i..].starts_with('：') {
                    return Some((start, i + '：'.len_utf8()));
                }
            }
        }
        search = start + "原因".len();
    }
    None
}

/// 去掉早期失败的协议包装 `阶段 / stage: <阶段>；原因 / reason: <原因>`，
/// 只留下可读原因。只删除完整的「阶段 → 分号 → 原因」双语包装；单独出现的
/// `原因 / reason:` 标签也去掉（早期失败可能只剩原因部分）。普通 `阶段: ...`
/// 字段（partial 结果）与真实原因里的分号都不动。
fn strip_protocol_wrapper(mut text: String) -> String {
    let mut search_from = 0;
    while let Some((start, label_end)) = find_stage_label(&text, search_from) {
        let rest = &text[label_end..];
        let line_end = rest.find('\n').unwrap_or(rest.len());
        let Some(sep_rel) = rest[..line_end].find(['；', ';']) else {
            search_from = start + "阶段".len();
            continue;
        };
        let sep_len = rest[sep_rel..].chars().next().map_or(1, char::len_utf8);
        let sep_end = label_end + sep_rel + sep_len;
        let after_sep = skip_horizontal_ws(&text, sep_end);
        let reason_label = find_reason_label(&text, after_sep)
            .filter(|(reason_start, _)| *reason_start == after_sep);
        if let Some((_, colon_end)) = reason_label {
            let reason_end = skip_horizontal_ws(&text, colon_end);
            text.replace_range(start..reason_end, "");
            search_from = start;
        } else {
            search_from = start + "阶段".len();
        }
    }

    let mut search_from = 0;
    while let Some((start, colon_end)) = find_reason_label(&text, search_from) {
        let end = skip_horizontal_ws(&text, colon_end);
        text.replace_range(start..end, "");
        search_from = start;
    }
    text
}

/// 把删除标记 / 协议包装后可能留下的悬空分号清掉：行首、行尾的半角/全角
/// 分号，以及相邻的重复 `；;`。行内的单个分号（真实原因）保持不动。
fn clean_display_lines(text: &str) -> String {
    let lines: Vec<String> = text
        .lines()
        .map(|line| {
            let trimmed = line.trim_start_matches(|ch: char| {
                ch.is_whitespace() || matches!(ch, '；' | ';' | '，' | ',' | '：' | ':')
            });
            let collapsed = collapse_repeated_semicolons(trimmed);
            collapsed
                .trim_end_matches(|ch: char| ch.is_whitespace() || matches!(ch, '；' | ';'))
                .to_string()
        })
        .collect();
    lines.join("\n").trim().to_string()
}

/// 把相邻的多个分号（`；；` / `；;` / `;;`，可夹横向空白）折叠成一个。
fn collapse_repeated_semicolons(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        out.push(ch);
        index += 1;
        if matches!(ch, '；' | ';') {
            loop {
                let mut next = index;
                while next < chars.len() && (chars[next] == ' ' || chars[next] == '\t') {
                    next += 1;
                }
                if next < chars.len() && matches!(chars[next], '；' | ';') {
                    index = next + 1;
                } else {
                    break;
                }
            }
        }
    }
    out
}

/// 管理员界面展示用的可读错误：去掉内部稳定标记、「回滚前提前上报」这类
/// 面向协议/排障的措辞，以及早期失败的 `阶段 / stage: …；原因 / reason: …`
/// 包装（只留原因）。原始字符串仍原样存在 DB 与日志里（供排障），这里只用于
/// 展示，绝不回写。
pub fn display_apply_error(error: &str) -> String {
    let mut text = error.to_string();
    // 去掉 `[agent.*]` 与主控本地失败使用的 `[server.*]` 内部标记；同时吞掉
    // 标记后面紧跟的横向空白，避免留下双空格。
    for marker in ["[agent.", "[server."] {
        while let Some(start) = text.find(marker) {
            let Some(rel_end) = text[start..].find(']') else {
                break;
            };
            let mut end = start + rel_end + 1;
            let bytes = text.as_bytes();
            while end < text.len() && (bytes[end] == b' ' || bytes[end] == b'\t') {
                end += 1;
            }
            let mut next = String::with_capacity(text.len());
            next.push_str(&text[..start]);
            next.push_str(&text[end..]);
            text = next;
        }
    }
    for phrase in [
        "xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)",
        "xray 应用失败，回滚前提前上报",
        "回滚前提前上报 / reported early before rollback",
        "reported early before rollback",
        "回滚前提前上报",
    ] {
        text = text.replace(phrase, "");
    }
    text = strip_protocol_wrapper(text);
    // 没有可清理内容时原样返回（包括普通错误里的空白与真实分号）。
    if text == error {
        return error.to_string();
    }
    clean_display_lines(&text)
}

/// 从 Agent 错误文本里解析「部分成功」详情。
///
/// 只认 [`PARTIAL_MARKER`]；没有标记（包括 `write_failed` / `commit_failed`
/// 等其它受管文件错误、网络错误、任意异常文案）一律返回 `None`，
/// 主控按原文展示，不能被误判成 partial。
///
/// 解析是**尽力而为**：Agent 的文案可能演进（多一句说明、少一个字段），
/// 但只要标记还在，就要尽量把已知信息抽出来，绝不因为缺字段丢掉「部分成功」
/// 这个结论：
///
/// * 缺 `阶段:` → `stage` 为空串；
/// * 缺 `n/total` → `n` 用已解析路径数、`total` 至少等于 `n`；
/// * 路径为空 → `effective` 为空数组（`total` 仍按文本保留）。
///
/// 路径按 Agent 的 `, ` 分隔符切分；路径本身含 `, ` 时无法与分隔符区分，
/// 这是文本契约的已知限制（Agent 侧受管路径都是证书/配置文件名）。
pub fn parse_partial(message: &str) -> Option<PartialApply> {
    let at = message.find(PARTIAL_MARKER)?;
    let rest = &message[at + PARTIAL_MARKER.len()..];

    // 阶段：`阶段: {label}；`（label 里不会出现全角分号）。
    let stage = rest
        .split_once("阶段: ")
        .map(|(_, after)| after.split('；').next().unwrap_or("").trim().to_string())
        .unwrap_or_default();

    let mut reported_count = None;
    let mut reported_total = None;
    let mut effective: Vec<String> = Vec::new();

    // 计数 + 路径：`已生效 {n}/{total}: {paths}；...`
    if let Some((_, after)) = rest.split_once("已生效 ") {
        // 路径列表到下一个全角分号为止，避免把「失败原因」里的逗号也吃进来。
        let head = after.split('；').next().unwrap_or("");
        let (numbers, paths) = match head.split_once(": ") {
            Some((numbers, paths)) => (numbers, Some(paths)),
            None => (head, None),
        };
        if let Some((count, total)) = numbers.trim().split_once('/') {
            reported_count = count.trim().parse::<usize>().ok();
            reported_total = total.trim().parse::<usize>().ok();
        }
        if let Some(paths) = paths {
            effective = paths
                .split(", ")
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(str::to_string)
                .collect();
        }
    }

    // 计数缺失 / 坏掉时以实际路径为准；`total` 不能小于已生效数，
    // 否则前端会出现「3/2 个文件已生效」这种自相矛盾的文案。
    let actual = effective.len();
    let total = reported_total
        .or(reported_count)
        .unwrap_or(actual)
        .max(actual);

    Some(PartialApply {
        stage,
        effective,
        total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Agent 侧 `ApplyFilesError::Display` 的真实形状（提交阶段失败，2/3 生效）。
    const PARTIAL_MESSAGE: &str = "[agent.apply_files.partial] 受管文件部分生效（partial success），\
         阶段: 提交 rename / commit；已生效 2/3: /etc/pierwave/xray/server.crt, /etc/pierwave/xray/server.key；\
         其余文件未生效、临时文件已清理；失败原因: 替换文件失败（/etc/pierwave/xray/ca.pem）: Is a directory";

    #[test]
    fn parses_normal_partial_marker() {
        let report = ApplyReport::from_result(7, false, Some(PARTIAL_MESSAGE));
        assert_eq!(report.status, ApplyStatus::Partial);
        assert_eq!(report.version, 7);
        assert_eq!(report.error.as_deref(), Some(PARTIAL_MESSAGE));
        let partial = report.partial.expect("应解析出 partial 详情");
        assert_eq!(partial.stage, "提交 rename / commit");
        assert_eq!(
            partial.effective,
            vec![
                "/etc/pierwave/xray/server.crt".to_string(),
                "/etc/pierwave/xray/server.key".to_string()
            ]
        );
        assert_eq!(partial.total, 3);
        assert_eq!(partial.effective_count(), 2);
        assert!(partial.is_meaningful());

        // 序列化带派生计数，API 消费者不用自己数。
        let value = serde_json::to_value(&partial).unwrap();
        assert_eq!(value["effective_count"], 2);
        assert_eq!(value["total"], 3);
        assert_eq!(value["stage"], "提交 rename / commit");
    }

    /// 字段缺失（阶段 / 计数）：仍然识别为 partial，用可用的信息降级。
    #[test]
    fn parses_partial_with_missing_fields() {
        // 没有 `阶段:`。
        let no_stage =
            "[agent.apply_files.partial] 受管文件部分生效，已生效 1/2: /a.pem；其余文件未生效";
        let partial = parse_partial(no_stage).expect("标记还在就必须识别");
        assert_eq!(partial.stage, "");
        assert_eq!(partial.effective, vec!["/a.pem"]);
        assert_eq!(partial.total, 2);

        // 没有 `n/total`：按实际路径数补齐，total 不能小于路径数。
        let no_counts =
            "[agent.apply_files.partial] 受管文件部分生效，已生效 : /a.pem, /b.pem；其余文件未生效";
        let partial = parse_partial(no_counts).expect("标记还在就必须识别");
        assert_eq!(partial.effective_count(), 2);
        assert_eq!(partial.total, 2);

        // 只有标记、其它什么都没有：不能 panic，也不能返回「没有 partial」。
        let only_marker = "[agent.apply_files.partial] boom";
        let partial = parse_partial(only_marker).expect("标记还在就必须识别");
        assert_eq!(partial.stage, "");
        assert!(partial.effective.is_empty());
        assert_eq!(partial.total, 0);
        assert!(!partial.is_meaningful());
    }

    /// 路径为空（提交阶段不可能发生，但文本解析必须能接住）：仍报 partial，
    /// `n = 0`、`total` 保留，前端显示「0/total」而不是把它当整体失败。
    #[test]
    fn parses_partial_with_empty_paths() {
        let report = ApplyResultFixture::partial("提交 rename / commit", 0, 2, "");
        let partial = report.partial.expect("路径为空也必须识别为 partial");
        assert_eq!(partial.effective_count(), 0);
        assert_eq!(partial.total, 2);
        assert_eq!(partial.stage, "提交 rename / commit");
        assert!(!partial.is_meaningful());
        assert_eq!(report.status, ApplyStatus::Partial);
    }

    /// 非 partial 的错误（受管文件整体失败 / 任意运行时错误）不被误判：
    /// 状态是 failed，错误原样保留。
    #[test]
    fn non_partial_errors_are_not_misclassified() {
        for message in [
            "[agent.apply_files.write_failed] 受管文件应用失败（managed files apply failed），阶段: 写临时文件 / write-temp；没有任何文件生效（no managed file was changed）；失败原因: 创建目录失败: /etc/pierwave/xray",
            "[agent.apply_files.commit_failed] 受管文件应用失败（managed files apply failed），阶段: 提交 rename / commit；没有任何文件生效（no managed file was changed）；失败原因: EIO",
            "dial master: connection refused",
            "受管文件部分生效", // 只有人话、没有稳定标记：不能靠文案猜。
            "",
        ] {
            let report = ApplyReport::from_result(3, false, Some(message));
            assert_eq!(
                report.status,
                ApplyStatus::Failed,
                "不能误判为 partial：{message}"
            );
            assert!(report.partial.is_none());
            let expected = message.trim();
            assert_eq!(
                report.error.as_deref(),
                if expected.is_empty() {
                    None
                } else {
                    Some(expected)
                },
                "错误原文必须保留：{message}"
            );
        }
    }

    /// 成功结果即使带着历史错误串也不能是 partial；空错误串归一化成 None。
    #[test]
    fn success_ignores_error_text_and_blank_errors_are_none() {
        let ok = ApplyReport::from_result(9, true, Some(PARTIAL_MESSAGE));
        assert_eq!(ok.status, ApplyStatus::Ok);
        assert!(ok.partial.is_none());
        assert!(ok.error.is_none());

        let ok = ApplyReport::from_result(9, true, None);
        assert_eq!(ok.status, ApplyStatus::Ok);

        let failed = ApplyReport::from_result(9, false, Some("   "));
        assert_eq!(failed.status, ApplyStatus::Failed);
        assert!(failed.error.is_none());
    }

    #[test]
    fn status_round_trips_through_db_strings() {
        for status in [ApplyStatus::Ok, ApplyStatus::Partial, ApplyStatus::Failed] {
            assert_eq!(ApplyStatus::from_db(status.as_str()), Some(status));
        }
        assert_eq!(ApplyStatus::from_db("bogus"), None);
    }

    /// 生成 Agent 契约形状的错误文本，避免测试里手写时漏掉分隔符。
    struct ApplyResultFixture;

    impl ApplyResultFixture {
        fn partial(stage: &str, count: usize, total: usize, paths: &str) -> ApplyReport {
            let message = format!(
                "[agent.apply_files.partial] 受管文件部分生效（partial success），\
                 阶段: {stage}；已生效 {count}/{total}: {paths}；其余文件未生效、临时文件已清理；\
                 失败原因: boom"
            );
            ApplyReport::from_result(1, false, Some(&message))
        }
    }
    // ---- (server_id, version) 去重 / 合并 ----------------------------------

    fn failed_report(version: i64, error: &str) -> ApplyReport {
        ApplyReport::from_result(version, false, Some(error))
    }

    #[test]
    fn same_version_final_failure_merges_richer_detail_without_reapplying() {
        let early = "[agent.apply.early] [stderr] 早期失败 phase: 健康检查";
        let final_error =
            "最终失败：原始失败 / 文件回滚 / 回滚后重启 / 回滚后健康检查；stderr: ...";
        let first = failed_report(7, early);
        let final_report = failed_report(7, final_error);

        assert_eq!(
            decide_apply_report(None, None, None, &first),
            ApplyReportDecision::Apply,
            "首次上报必须落库并广播"
        );
        assert_eq!(
            decide_apply_report(Some(7), Some("failed"), Some(early), &final_report),
            ApplyReportDecision::MergeDetail,
            "同版本最终失败只补充详情，不能再次 Apply"
        );
        assert_eq!(
            decide_apply_report(
                Some(7),
                Some("failed"),
                final_report.error.as_deref(),
                &final_report,
            ),
            ApplyReportDecision::Ignore,
            "同一最终失败重复上报要忽略"
        );
        assert_eq!(
            decide_apply_report(Some(7), Some("failed"), Some(final_error), &first),
            ApplyReportDecision::Ignore,
            "早期失败不能覆盖更完整的最终失败"
        );
    }

    #[test]
    fn same_version_failure_without_early_still_applies_and_duplicates_are_ignored() {
        let only_final = failed_report(9, "最终失败：回滚完成");
        assert_eq!(
            decide_apply_report(None, None, None, &only_final),
            ApplyReportDecision::Apply
        );
        assert_eq!(
            decide_apply_report(Some(8), Some("ok"), None, &only_final),
            ApplyReportDecision::Apply,
            "新版本失败覆盖旧版本成功"
        );
        assert_eq!(
            decide_apply_report(
                Some(9),
                Some("failed"),
                Some("最终失败：回滚完成"),
                &only_final
            ),
            ApplyReportDecision::Ignore,
            "同版本同内容重复失败不重复处理"
        );
    }

    #[test]
    fn older_version_late_result_never_overwrites_newer_version() {
        let late_old = failed_report(4, "旧版本失败");
        assert_eq!(
            decide_apply_report(Some(5), Some("failed"), Some("新版本失败"), &late_old),
            ApplyReportDecision::Ignore
        );
        let late_old_ok = ApplyReport::from_result(4, true, None);
        assert_eq!(
            decide_apply_report(Some(5), Some("ok"), None, &late_old_ok),
            ApplyReportDecision::Ignore
        );
        let newer_ok = ApplyReport::from_result(6, true, None);
        assert_eq!(
            decide_apply_report(Some(5), Some("failed"), Some("旧失败"), &newer_ok),
            ApplyReportDecision::Apply
        );
        // 同版本但库里没有可读结论（脏/旧数据）：仍要广播首次结论。
        assert_eq!(
            decide_apply_report(Some(5), None, None, &failed_report(5, "首次可读结论")),
            ApplyReportDecision::Apply
        );
    }

    #[test]
    fn same_version_success_resolves_failure_but_cannot_be_downgraded() {
        let ok = ApplyReport::from_result(8, true, None);
        assert_eq!(
            decide_apply_report(Some(8), Some("failed"), Some("失败详情"), &ok),
            ApplyReportDecision::Apply
        );
        assert_eq!(
            decide_apply_report(Some(8), Some("ok"), None, &ok),
            ApplyReportDecision::Ignore
        );
        assert_eq!(
            decide_apply_report(
                Some(8),
                Some("ok"),
                None,
                &failed_report(8, "[agent.apply.early] 迟到的早期失败"),
            ),
            ApplyReportDecision::Ignore
        );
    }

    // ---- 失败节点归因 / attribution -----------------------------------------

    fn attribution_node(id: &str, tag: &str, name: &str, port: i64) -> Node {
        Node {
            id: id.into(),
            server_id: "server-1".into(),
            tag: tag.into(),
            name: name.into(),
            protocol: "vless".into(),
            transport: "tcp".into(),
            security: "none".into(),
            port,
            public_port: None,
            config_json: "{}".into(),
            enabled: 1,
            created_at: 1,
            cert_id: None,
            bandwidth_kbps: None,
            tags: "[]".into(),
            region: None,
        }
    }

    fn named_ids(server: &str, nodes: &[Node], error: &str) -> Vec<String> {
        let refs: Vec<&Node> = nodes.iter().collect();
        node_ids_named_by_apply_error(server, &refs, error)
    }

    #[test]
    fn apply_error_port_marks_only_the_node_listening_on_that_port() {
        let nodes = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-b", "node-b", "香港 B", 20051),
            attribution_node("n-c", "node-c", "香港 C", 443),
        ];
        for error in [
            "[agent.apply.early] ... 阶段 / stage: 端口预检 / port preflight；原因 / reason: \
             [agent.apply.port_preflight] xray 入站端口预检失败: 端口 20050 已被占用 / address in use（tcp 0.0.0.0:20050）：bind",
            "listen tcp 0.0.0.0:20050: bind: address already in use",
            "bind failed: port 20050 is already in use",
            "listen tcp :20050: bind: address in use",
        ] {
            assert_eq!(
                named_ids("hk-1", &nodes, error),
                vec!["n-a".to_string()],
                "只应标出端口 20050 的节点：{error}"
            );
        }
    }

    #[test]
    fn apply_error_port_without_a_matching_node_does_not_mark_everything() {
        let nodes = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-b", "node-b", "香港 B", 20051),
        ];
        // API 入站 10085 不是任何节点：不能退化成整台服务器都标红。
        let error = "[agent.apply.port_preflight] xray 入站端口预检失败: 端口 10085 已被占用 / address in use（tcp 127.0.0.1:10085）";
        assert!(named_ids("hk-1", &nodes, error).is_empty());
        // 时间格式之类的 `12:30` 不能误识别成端口。
        assert!(named_ids("hk-1", &nodes, r#""ts": "12:30" connection refused"#).is_empty());
    }

    #[test]
    fn apply_error_inbound_tag_and_generated_tag_match_only_that_node() {
        let nodes = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-b", "node-b", "香港 B", 20051),
        ];
        assert_eq!(
            named_ids(
                "hk-1",
                &nodes,
                "xray validate failed: inbound tag \"node-b\" not found"
            ),
            vec!["n-b".to_string()]
        );
        // `node-b` 不能因是 `node-bb` 的子串而误命中。
        let with_similar = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-bb", "node-bb", "香港 BB", 20051),
        ];
        assert!(named_ids("hk-1", &with_similar, "inbound tag \"node-b\"").is_empty());

        // 节点没填 tag 时，下发给 Agent 的 inbound tag 是 `{server}-{port}-{index}`。
        let generated = vec![
            attribution_node("g-a", "", "节点甲", 20050),
            attribution_node("g-b", "", "节点乙", 20051),
        ];
        assert_eq!(
            named_ids("hk-1", &generated, "inbound tag hk-1-20051-1 failed"),
            vec!["g-b".to_string()]
        );
    }

    #[test]
    fn apply_error_node_name_is_matched_as_a_whole_token_only() {
        let nodes = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-b", "node-b", "香港 B", 20051),
        ];
        assert_eq!(
            named_ids("hk-1", &nodes, "节点「香港 B」应用失败：connection refused"),
            vec!["n-b".to_string()]
        );
        // `香港 A` 是 `香港 A2` 的子串，不能把两个都标红。
        let similar = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-a2", "node-a2", "香港 A2", 20051),
        ];
        assert_eq!(
            named_ids("hk-1", &similar, "节点「香港 A」应用失败"),
            vec!["n-a".to_string()]
        );
    }

    #[test]
    fn unknown_apply_error_names_no_node() {
        let nodes = vec![
            attribution_node("n-a", "node-a", "香港 A", 20050),
            attribution_node("n-b", "node-b", "香港 B", 20051),
        ];
        for error in [
            "xray failed health check: connection refused",
            "managed files apply failed: EIO",
            "context deadline exceeded",
            "",
        ] {
            assert!(
                named_ids("hk-1", &nodes, error).is_empty(),
                "未知错误不能给所有节点加 apply_failed：{error}"
            );
        }
    }

    #[test]
    fn display_apply_error_removes_internal_markers_but_keeps_the_reason() {
        let early = "[agent.apply.early] xray 应用失败，回滚前提前上报 / xray apply failed (reported early before rollback)；阶段 / stage: 端口预检 / port preflight；原因 / reason: [agent.apply.port_preflight] xray 入站端口预检失败 / xray inbound port preflight failed: 端口 20050 已被占用 / address in use（tcp 0.0.0.0:20050）：bind";
        let shown = display_apply_error(early);
        assert!(!shown.contains("[agent."), "{shown}");
        assert!(!shown.contains("回滚前提前上报"), "{shown}");
        assert!(!shown.contains("reported early before rollback"), "{shown}");
        // 协议的「阶段 / stage」「原因 / reason」包装整体去掉，只留可读原因。
        assert!(!shown.contains("阶段"), "{shown}");
        assert!(!shown.contains("stage"), "{shown}");
        assert!(!shown.contains("原因"), "{shown}");
        assert!(!shown.contains("reason"), "{shown}");
        assert!(shown.starts_with("xray 入站端口预检失败"), "{shown}");
        assert!(shown.contains("端口 20050 已被占用"), "{shown}");
        assert!(
            shown.contains("端口 20050 已被占用 / address in use"),
            "{shown}"
        );
        assert!(
            !shown.starts_with('；') && !shown.starts_with(';'),
            "无悬空前导分号：{shown}"
        );
        assert_eq!(display_apply_error(&shown), shown, "清理必须是幂等的");

        let final_only = "[agent.apply.port_preflight] xray 入站端口预检失败: 端口 20050 已被占用 / address in use";
        let shown = display_apply_error(final_only);
        assert!(!shown.contains("[agent."), "{shown}");
        assert!(shown.contains("端口 20050 已被占用"), "{shown}");

        // 主控本地渲染失败带 `[server.*]` 标记：展示层同样剥掉，只留原因。
        let nic = "[server.nic_address_unavailable] 服务器「hk-1」尚未上报网卡列表或上报为空，无法按网卡「eth0」下发 / Server \"hk-1\" has not reported any interfaces (or reported an empty list), so NIC \"eth0\" cannot be applied";
        let shown = display_apply_error(nic);
        assert!(!shown.contains("[server."), "{shown}");
        assert!(shown.contains("尚未上报网卡列表"), "{shown}");
        assert_eq!(display_apply_error(&shown), shown, "清理必须是幂等的");

        // 只剩「原因 / reason」标签（没有 stage 段）时同样去掉标签。
        assert_eq!(
            display_apply_error(
                "；原因 / reason: [agent.apply.port_preflight] 端口 20050 已被占用"
            ),
            "端口 20050 已被占用"
        );

        // 删除后留下的行首 / 行尾 / 重复分号被清理；真实原因里的单个分号保留。
        assert_eq!(
            display_apply_error(
                "[agent.apply.early] 早期失败；；；\n；[agent.x] 原因: A；B；\n尾部；"
            ),
            "早期失败\n原因: A；B\n尾部"
        );
        assert_eq!(
            display_apply_error("[agent.x] 阶段 / stage: 校验 / validate；原因 / reason: A；B；C"),
            "A；B；C",
            "真实原因里的分号不能误删"
        );

        // partial 的普通 `阶段: ...` 字段与真实原因的分号都保持原样。
        let partial = "[agent.apply_files.partial] 受管文件部分生效（partial success），阶段: 提交 rename / commit；已生效 2/3: /a.pem, /b.pem；其余文件未生效";
        assert_eq!(
            display_apply_error(partial),
            "受管文件部分生效（partial success），阶段: 提交 rename / commit；已生效 2/3: /a.pem, /b.pem；其余文件未生效"
        );

        // 没有内部标记的普通错误原样保留（展示层不改写真实原因）。
        for plain in [
            "xray 启动失败：listen tcp 0.0.0.0:443: bind: address already in use",
            "invalid request user id",
            "受管文件应用失败：EIO",
            "  keep the original  ",
        ] {
            assert_eq!(display_apply_error(plain), plain);
        }
    }
}
