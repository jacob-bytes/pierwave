//! Xray 流量采样：执行 `xray api statsquery`、解析 email 维度计数器、算增量。
//!
//! 基线（`last`）只在本进程内保存，跨重连保留：断线重连不能把「已上报的累计值」
//! 再报一遍，否则主控会重复计费。
//!
//! 新进程的**第一次成功采样只对齐基线、不上报任何 delta**：Xray 的累计计数
//! 自它启动以来一直存在，Agent 重启不会让它归零；首轮按增量上报会把整段历史
//! 重复计费，而主控那边的 `boot_id` 是新的，去重键挡不住。空快照同样算
//! 「基线已建立」，避免下一轮又退回首轮语义或把历史整份上报。
//!
//! 建立基线后，Xray 重启会让计数器归零，表现为 `now < last`，此时按整份新
//! 计数上报并 warn。

use std::collections::HashMap;

use anyhow::{Context, Result};
use pierwave_proto::TrafficDelta;

use crate::{command_output, run_program};

/// 每个 email 的 (uplink, downlink) 累计计数。
pub type Snapshot = HashMap<String, (u64, u64)>;

/// 一轮采样的结果。
#[derive(Debug, Default)]
pub struct Sample {
    /// 只包含非零增量，按 email 排序，保证上报 JSON 稳定。
    pub deltas: Vec<TrafficDelta>,
    /// 本轮是否检测到计数器归零（Xray 重启）。
    pub reset: bool,
}

/// 跨重连保留的采样器：内存里保存上一轮快照。
#[derive(Debug, Default)]
pub struct TrafficSampler {
    last: Snapshot,
    /// 是否已经成功建立过基线。空快照也算建立，所以不能用 `last.is_empty()` 代替。
    baseline_established: bool,
}

impl TrafficSampler {
    pub fn new() -> Self {
        Self::default()
    }

    /// 执行配置的采样命令；命令失败或输出不是合法 JSON 时返回 `Err`，
    /// **不修改 `last` / `baseline_established`**，下一轮重新建立基线。
    pub fn sample(&mut self, command: &str) -> Result<Sample> {
        let snapshot = query_stats(command)?;
        Ok(self.advance(snapshot))
    }

    /// 用一份新快照推进基线并算增量；拆出来便于纯逻辑单测。
    pub fn advance(&mut self, now: Snapshot) -> Sample {
        // 新进程的第一次成功采样只建立基线：Xray 的累计值可能从它启动以来
        // 一直在涨，而 Agent 的 boot_id 已经换了，主控无法据此去重。
        // 这一轮必须返回空 delta；否则会把历史流量整份重复计费。
        // 空快照也走这里，把「基线已建立」记下来。
        if !self.baseline_established {
            self.baseline_established = true;
            self.last = now;
            return Sample::default();
        }

        let mut deltas = Vec::new();
        let mut reset = false;

        for (email, &(uplink, downlink)) in &now {
            let (delta_up, delta_down) = match self.last.get(email) {
                // 正常情况：计数器只增不减。
                Some(&(last_up, last_down)) if uplink >= last_up && downlink >= last_down => {
                    (uplink - last_up, downlink - last_down)
                }
                // 任一方向变小 = Xray 重启后计数器归零，按当前值全量算。
                Some(_) => {
                    reset = true;
                    (uplink, downlink)
                }
                // 基线建立后才第一次出现的 email：可能是刚创建的用户，也可能是
                // 建立基线时那一刻快照里没有的存量用户，两者无法区分。
                // 按「不重复计费」优先：只对齐基线，不把累计值当增量上报；
                // 从下一轮起正常差分。
                None => (0, 0),
            };
            if delta_up > 0 || delta_down > 0 {
                deltas.push(TrafficDelta {
                    email: email.clone(),
                    uplink: delta_up,
                    downlink: delta_down,
                });
            }
        }

        deltas.sort_by(|left, right| left.email.cmp(&right.email));
        // 只有成功解析出快照才覆盖基线；失败的轮次不会走到这里。
        // 这里只增不删：快照里暂时缺某个 email（例如 Xray 刚重启）时保留旧基线，
        // 等它重新出现且计数更小，才会按「计数器归零」全量上报。
        for (email, counters) in now {
            self.last.insert(email, counters);
        }

        Sample { deltas, reset }
    }

    #[cfg(test)]
    fn baseline(&self) -> &Snapshot {
        &self.last
    }
}

/// 解析 `xray api statsquery` 的 JSON：
/// `{"stat":[{"name":"user>>>a@b>>>traffic>>>uplink","value":"123"}]}`。
///
/// 只认 `user>>>` 前缀（计费口径）；`inbound>>>` 等其它维度忽略。
/// 无法识别的条目跳过而不是整份失败，避免一条脏数据让整轮流量丢失。
pub fn parse_snapshot(raw: &str) -> Result<Snapshot> {
    let value: serde_json::Value =
        serde_json::from_str(raw).context("Xray statsquery 输出不是 JSON")?;
    let stats = value
        .get("stat")
        .and_then(serde_json::Value::as_array)
        .context("Xray statsquery 输出缺少 stat 数组")?;

    let mut snapshot = Snapshot::new();
    for stat in stats {
        let Some(name) = stat.get("name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some(value) = stat.get("value").and_then(stat_value) else {
            continue;
        };
        let Some((email, direction)) = parse_name(name) else {
            continue;
        };
        let entry = snapshot.entry(email.to_string()).or_insert((0, 0));
        match direction {
            "uplink" => entry.0 = entry.0.saturating_add(value),
            "downlink" => entry.1 = entry.1.saturating_add(value),
            _ => {}
        }
    }
    Ok(snapshot)
}

fn stat_value(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::String(text) => text.trim().parse::<u64>().ok(),
        serde_json::Value::Number(number) => number.as_u64(),
        _ => None,
    }
}

/// `user>>>{email}>>>traffic>>>uplink` → `(email, "uplink")`。
fn parse_name(name: &str) -> Option<(&str, &str)> {
    let rest = name.strip_prefix("user>>>")?;
    let (email, direction) = rest.rsplit_once(">>>traffic>>>")?;
    if email.is_empty() {
        return None;
    }
    Some((email, direction))
}

/// 执行命令并解析 stdout；失败时把 stderr 带进错误信息，便于排查。
fn query_stats(command: &str) -> Result<Snapshot> {
    if command.trim().is_empty() {
        anyhow::bail!("stats_query_command 为空，跳过流量采样");
    }
    let output = run_program(command, None)?;
    if !output.status.success() {
        let detail = command_output(&output);
        anyhow::bail!("statsquery 命令失败（{}）{detail}", output.status);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_snapshot(&stdout)
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;

    const EMAIL: &str = "user-1@hk-1";

    fn json(uplink: u64, downlink: u64) -> String {
        format!(
            r#"{{"stat":[
                {{"name":"user>>>{EMAIL}>>>traffic>>>uplink","value":"{uplink}"}},
                {{"name":"user>>>{EMAIL}>>>traffic>>>downlink","value":"{downlink}"}}
            ]}}"#
        )
    }

    fn delta_of(sample: &Sample, email: &str) -> (u64, u64) {
        sample
            .deltas
            .iter()
            .find(|delta| delta.email == email)
            .map(|delta| (delta.uplink, delta.downlink))
            .unwrap_or((0, 0))
    }

    fn snap(entries: &[(&str, (u64, u64))]) -> Snapshot {
        entries
            .iter()
            .map(|(email, counters)| ((*email).to_string(), *counters))
            .collect()
    }

    #[test]
    fn parses_user_counters_and_ignores_other_dimensions() {
        let raw = r#"{"stat":[
            {"name":"user>>>alice@node-a>>>traffic>>>uplink","value":"123"},
            {"name":"user>>>alice@node-a>>>traffic>>>downlink","value":"456"},
            {"name":"user>>>bob@node-b>>>traffic>>>uplink","value":789},
            {"name":"inbound>>>node-a>>>traffic>>>uplink","value":"9999"},
            {"name":"user>>>broken","value":"1"},
            {"name":"user>>>weird@x>>>traffic>>>uplink","value":"not-a-number"}
        ]}"#;
        let snapshot = parse_snapshot(raw).unwrap();

        assert_eq!(snapshot.get("alice@node-a"), Some(&(123, 456)));
        // value 也接受 JSON 数字，便于兼容不同版本输出。
        assert_eq!(snapshot.get("bob@node-b"), Some(&(789, 0)));
        assert!(!snapshot.contains_key("weird@x"));
        assert_eq!(snapshot.len(), 2);
    }

    #[test]
    fn parses_both_directions_of_the_same_user() {
        let snapshot = parse_snapshot(&json(1000, 500)).unwrap();
        assert_eq!(snapshot.get(EMAIL), Some(&(1000, 500)));
    }

    #[test]
    fn rejects_non_json_and_missing_stat() {
        assert!(parse_snapshot("not-json").is_err());
        assert!(parse_snapshot("{}").is_err());
        assert!(parse_snapshot(r#"{"stat":[]}"#).unwrap().is_empty());
    }

    #[test]
    fn first_advance_only_establishes_baseline() {
        let mut sampler = TrafficSampler::new();

        let first = sampler.advance(snap(&[("a@n", (1000, 500))]));
        assert!(first.deltas.is_empty(), "新进程首轮不能上报任何 delta");
        assert!(!first.reset, "首轮不是计数器重置");
        assert_eq!(sampler.baseline().get("a@n"), Some(&(1000, 500)));
    }

    #[test]
    fn second_advance_reports_increment_since_baseline() {
        let mut sampler = TrafficSampler::new();
        sampler.advance(snap(&[("a@n", (1000, 500))]));

        let second = sampler.advance(snap(&[("a@n", (3000, 1500))]));
        assert_eq!(delta_of(&second, "a@n"), (2000, 1000));
        assert!(!second.reset);
    }

    #[test]
    fn increments_are_relative_to_the_previous_snapshot() {
        let mut sampler = TrafficSampler::new();

        let first = sampler.advance(snap(&[("a@n", (1000, 500))]));
        assert!(first.deltas.is_empty(), "首轮只建立基线");
        assert!(!first.reset);

        let second = sampler.advance(snap(&[("a@n", (3000, 1500))]));
        assert_eq!(delta_of(&second, "a@n"), (2000, 1000));
        assert!(!second.reset);

        // 计数不变 → 不上报。
        let third = sampler.advance(snap(&[("a@n", (3000, 1500))]));
        assert!(third.deltas.is_empty());
        assert!(!third.reset);
    }

    #[test]
    fn empty_first_snapshot_still_establishes_baseline() {
        let mut sampler = TrafficSampler::new();

        let empty = sampler.advance(Snapshot::new());
        assert!(empty.deltas.is_empty());
        assert!(!empty.reset);

        // 基线建立后才第一次出现的用户：不能把 Xray 自启动以来的累计值
        // 当成增量整份上报，这一轮只给该用户对齐基线。
        let first_seen = sampler.advance(snap(&[("new@n", (1000, 500))]));
        assert!(
            first_seen.deltas.is_empty(),
            "首次出现的用户只建立基线，不报全量"
        );
        assert!(!first_seen.reset);

        // 从下一轮起正常差分，只报增量。
        let grown = sampler.advance(snap(&[("new@n", (1500, 800))]));
        assert_eq!(delta_of(&grown, "new@n"), (500, 300));
        assert!(!grown.reset);
    }

    #[test]
    fn only_non_zero_deltas_are_reported() {
        let mut sampler = TrafficSampler::new();
        // 首轮只建立基线；先让三个用户以 0 计数进入基线。
        sampler.advance(snap(&[
            ("zero@n", (0, 0)),
            ("up@n", (0, 0)),
            ("down@n", (0, 0)),
        ]));

        let sample = sampler.advance(snap(&[
            ("zero@n", (0, 0)),
            ("up@n", (10, 0)),
            ("down@n", (0, 10)),
        ]));

        let emails: Vec<&str> = sample.deltas.iter().map(|d| d.email.as_str()).collect();
        assert_eq!(emails, vec!["down@n", "up@n"], "按 email 排序且不含零项");
    }

    #[test]
    fn counter_reset_reports_full_values() {
        let mut sampler = TrafficSampler::new();
        sampler.advance(snap(&[("a@n", (5000, 3000))]));

        let reset = sampler.advance(snap(&[("a@n", (800, 200))]));
        assert!(reset.reset, "now < last 应识别为 Xray 重启");
        assert_eq!(delta_of(&reset, "a@n"), (800, 200));
    }

    #[test]
    fn one_direction_reset_also_counts_as_reset() {
        let mut sampler = TrafficSampler::new();
        sampler.advance(snap(&[("a@n", (1000, 1000))]));

        // 上行变大、下行归零：任一方向倒退就按重置处理。
        let sample = sampler.advance(snap(&[("a@n", (2000, 10))]));
        assert!(sample.reset);
        assert_eq!(delta_of(&sample, "a@n"), (2000, 10));
    }

    #[test]
    fn empty_snapshot_does_not_drop_existing_baseline() {
        let mut sampler = TrafficSampler::new();
        sampler.advance(snap(&[("a@n", (1000, 500))]));

        // Xray 刚重启时可能短暂查不到任何用户；旧基线必须保留，
        // 等用户重新出现且计数更小时才能识别成「计数器归零」。
        assert!(sampler.advance(Snapshot::new()).deltas.is_empty());
        let reset = sampler.advance(snap(&[("a@n", (300, 100))]));
        assert!(reset.reset);
        assert_eq!(delta_of(&reset, "a@n"), (300, 100));
    }

    /// 每个用例独立临时目录，Drop 时清理。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("pierwave-stats-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn script(&self) -> PathBuf {
            self.0.join("stats.sh")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn write_script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;

        std::fs::write(path, body).unwrap();
        let mut perms = std::fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn failed_sample_does_not_overwrite_baseline() {
        let dir = TempDir::new();
        let script = dir.script();
        let command = script.to_str().unwrap().to_string();
        let mut sampler = TrafficSampler::new();

        write_script(
            &script,
            &format!("#!/bin/sh\ncat <<'JSON'\n{}\nJSON\n", json(1000, 500)),
        );
        let first = sampler.sample(&command).unwrap();
        assert!(first.deltas.is_empty(), "首轮只建立基线");
        assert_eq!(sampler.baseline().get(EMAIL), Some(&(1000, 500)));

        // 输出不是 JSON：本轮失败，但基线保持 1000/500。
        write_script(&script, "#!/bin/sh\necho not-json\n");
        assert!(sampler.sample(&command).is_err());
        assert_eq!(
            sampler.baseline().get(EMAIL),
            Some(&(1000, 500)),
            "失败轮次不能覆盖上一轮基线"
        );

        // 命令非零退出：同样不算基线。
        write_script(&script, "#!/bin/sh\necho boom >&2\nexit 1\n");
        assert!(sampler.sample(&command).is_err());
        assert_eq!(sampler.baseline().get(EMAIL), Some(&(1000, 500)));

        // 恢复后应从旧基线继续，而不是把 3000 全量重报。
        write_script(
            &script,
            &format!("#!/bin/sh\ncat <<'JSON'\n{}\nJSON\n", json(3000, 1500)),
        );
        let recovered = sampler.sample(&command).unwrap();
        assert_eq!(delta_of(&recovered, EMAIL), (2000, 1000));
        assert!(!recovered.reset);
    }

    #[cfg(unix)]
    #[test]
    fn empty_command_fails_without_touching_baseline() {
        let mut sampler = TrafficSampler::new();
        assert!(sampler.sample("   ").is_err());
        assert!(sampler.baseline().is_empty());
    }
}
