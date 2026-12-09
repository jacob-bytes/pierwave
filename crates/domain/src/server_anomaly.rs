//! 服务器异常检测的**纯规则**：持续高 CPU 与连接数暴涨。
//!
//! 这里只放阈值与判定，不读数据库、不发告警：采样窗口由调度器从
//! `repo::server_samples` 读出后按**时间倒序**传进来，命中后再走主控的
//! `alerts::notify` 通道。这样规则本身可以脱离 SQLite 单测，阈值也只有一份。
//!
//! 两个规则都只对「当前在线」的服务器生效（调度器只挑 `status = 'online'`），
//! 未知 / 离线的服务器不参与检测——离线时采样可能停在掉线前的最后一帧，
//! 拿它判断会把「已经断开」误报成「CPU 持续过高」。采样查询还额外限定
//! `online = 1`，把升级前遗留的离线残值行也排除在外。
//!
//! English: pure anomaly rules (sustained high CPU and connection spikes).
//! Thresholds and window arithmetic live here; the scheduler loads newest-first
//! samples from `repo::server_samples` and sends hits through `alerts::notify`.
//! Only servers whose current status is online are evaluated, and the sample
//! queries also require `online = 1` so stale offline rows from before the
//! upgrade cannot be mistaken for continuous load.

/// 一条带时间戳的连接数采样，**新 → 旧**传入规则。
///
/// 基线窗口必须锚定样本自身的 `ts`：检测比最新采样晚 1–2 分钟时，用墙钟
/// 对齐会把窗口整体后移、把最老的尖峰算进分母。`ts` 是采样整分钟时间戳，
/// `conn_count` 为 NULL 表示该在线采样没有连接数读数（规则层会中断连续计数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnSample {
    pub ts: i64,
    pub conn_count: Option<i64>,
}

/// 持续高 CPU 需要的连续 1 分钟采样数（10 个 = 10 分钟）。
pub const CPU_WINDOW_SAMPLES: usize = 10;
/// 单个采样判为「高 CPU」的阈值（百分比，含等于）。
pub const CPU_THRESHOLD_PERCENT: f64 = 90.0;
/// 连接暴涨需要的连续采样数（3 个 = 3 分钟）。
pub const CONN_WINDOW_SAMPLES: usize = 3;
/// 连接基线窗口：3 个暴涨样本之前再往前 30 分钟。
pub const CONN_BASELINE_SECS: i64 = 30 * 60;
/// 基线均值低于该值时不判暴涨（连接数太小的相对波动没有意义）。
pub const CONN_MIN_BASELINE: f64 = 10.0;
/// 连接数的绝对下限：阈值永远不低于 50，避免低基线时 1→3 也告警。
pub const CONN_MIN_CONNECTIONS: i64 = 50;
/// 当前连接数相对基线的倍数阈值。
pub const CONN_MULTIPLIER: f64 = 3.0;

/// 一次持续高 CPU 命中。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CpuSustained {
    /// 最近一个采样的 CPU（百分比）。
    pub current: f64,
    /// 10 个采样的平均值（百分比）。
    pub average: f64,
    /// 已持续的分钟数（= 窗口内采样数 × 采样间隔）。
    pub minutes: u32,
}

/// 一次连接暴涨命中。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConnSpike {
    /// 最近一个采样的连接数。
    pub current: i64,
    /// 前 30 分钟基线均值。
    pub baseline: f64,
    /// 当前 / 基线。
    pub multiple: f64,
}

/// 判定持续高 CPU。
///
/// `newest_first` 必须是**时间倒序**的 `cpu_percent`（最新在前）。要求最近
/// [`CPU_WINDOW_SAMPLES`] 个样本都存在且每个都 `>= [`CPU_THRESHOLD_PERCENT`]`；
/// 任意一个 NULL、样本不足 10 个、或有一个低于阈值都不触发。
///
/// 传入超过 10 个样本时只看最新的 10 个；更早的数据不影响判定。
pub fn cpu_sustained(newest_first: &[Option<f64>]) -> Option<CpuSustained> {
    let window = newest_first.get(..CPU_WINDOW_SAMPLES)?;
    let mut sum = 0.0;
    for sample in window {
        let value = (*sample)?;
        // NaN / 无穷不是有效读数：显式挡掉，避免 `value < 阈值` 对 NaN 为 false
        // 而让脏值混进「10 个都高」的判定。
        if !value.is_finite() || value < CPU_THRESHOLD_PERCENT {
            return None;
        }
        sum += value;
    }
    Some(CpuSustained {
        // 窗口非空，`get(..N)` 已经保证长度；`?` 只为显式处理 None。
        current: window.first().copied().flatten()?,
        average: sum / window.len() as f64,
        minutes: CPU_WINDOW_SAMPLES as u32,
    })
}

/// 判定连接暴涨。
///
/// `newest_first` 是时间倒序的 [`ConnSample`]（最新在前）；`baseline` 是 3 个
/// 样本窗口**之前** 30 分钟的 `AVG(conn_count)`。
///
/// 触发条件（全部满足）：
/// * 基线存在且 `>= [`CONN_MIN_BASELINE`]`（无数据 / 太低不触发）；
/// * 最近 [`CONN_WINDOW_SAMPLES`] 个样本都存在且每个都
///   `>= max(`[`CONN_MIN_CONNECTIONS`]`, 基线 × `[`CONN_MULTIPLIER`]`)`。
///
/// 时间戳只用来计算基线窗口，不参与阈值判定；判定仍严格按「最近 3 个样本」。
pub fn conn_spike(newest_first: &[ConnSample], baseline: Option<f64>) -> Option<ConnSpike> {
    let baseline = baseline.filter(|value| value.is_finite() && *value >= CONN_MIN_BASELINE)?;
    let window = newest_first.get(..CONN_WINDOW_SAMPLES)?;
    let threshold = (baseline * CONN_MULTIPLIER).max(CONN_MIN_CONNECTIONS as f64);
    let mut current = 0_i64;
    for (index, sample) in window.iter().enumerate() {
        let value = sample.conn_count?;
        if (value as f64) < threshold {
            return None;
        }
        if index == 0 {
            current = value;
        }
    }
    Some(ConnSpike {
        current,
        baseline,
        multiple: current as f64 / baseline,
    })
}

/// 连接暴涨基线窗口 `[since, until)`，单位 Unix 秒。
///
/// **锚定最新连接样本的 `ts`**，而不是墙钟 `now`：3 个样本占用最新样本及其
/// 之前两个采样周期，基线取这 3 个样本**之前**的 30 分钟。检测任务比最新
/// 采样晚 1–2 分钟运行时，墙钟对齐会把窗口整体后移、把最老的尖峰算进分母，
/// 3 倍边界就会漏报；用样本时间戳排序则相位无关。
///
/// 样本不足 [`CONN_WINDOW_SAMPLES`] 个时返回 `None`（没有可判定的窗口）。
/// 基线刻意不含暴涨样本本身，否则 3 个尖峰会把自己算进分母，倍数被稀释。
pub fn conn_baseline_window(samples: &[ConnSample]) -> Option<(i64, i64)> {
    let window = samples.get(..CONN_WINDOW_SAMPLES)?;
    // 用 min 而不是 `window[2]`：调用方约定新 → 旧，但纯函数不依赖顺序。
    let oldest = window.iter().map(|sample| sample.ts).min()?;
    let until = oldest;
    Some((until.saturating_sub(CONN_BASELINE_SECS), until))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repo::server_samples::SAMPLE_INTERVAL_SECS;

    fn cpus(value: f64) -> Vec<Option<f64>> {
        vec![Some(value); CPU_WINDOW_SAMPLES]
    }

    #[test]
    fn ten_high_cpu_samples_trigger() {
        let hit = cpu_sustained(&cpus(95.0)).expect("10 个 95% 必须触发");
        assert_eq!(hit.current, 95.0);
        assert_eq!(hit.average, 95.0);
        assert_eq!(hit.minutes, 10);
    }

    #[test]
    fn exact_threshold_counts_as_high() {
        let hit = cpu_sustained(&cpus(90.0)).expect("== 90% 是阈值内");
        assert_eq!(hit.current, 90.0);
    }

    #[test]
    fn nine_samples_do_not_trigger() {
        let mut samples = cpus(99.0);
        samples.pop();
        assert_eq!(cpu_sustained(&samples), None);
        assert_eq!(cpu_sustained(&[]), None);
    }

    #[test]
    fn null_cpu_sample_breaks_the_streak() {
        let mut samples = cpus(99.0);
        samples[4] = None;
        assert_eq!(cpu_sustained(&samples), None);
    }

    #[test]
    fn one_low_cpu_sample_breaks_the_streak() {
        let mut samples = cpus(99.0);
        samples[9] = Some(89.9);
        assert_eq!(cpu_sustained(&samples), None);
    }

    #[test]
    fn older_samples_beyond_the_window_are_ignored() {
        let mut samples = cpus(99.0);
        // 第 11 个（更早）样本很低：不影响最近 10 个的判定。
        samples.push(Some(1.0));
        assert!(cpu_sustained(&samples).is_some());
    }

    #[test]
    fn average_and_current_come_from_the_ten_sample_window() {
        let mut samples = vec![Some(100.0); 9];
        samples.push(Some(90.0));
        let hit = cpu_sustained(&samples).unwrap();
        assert_eq!(hit.current, 100.0);
        assert!((hit.average - 99.0).abs() < f64::EPSILON);
    }

    /// 时间倒序的连接样本辅助：最新在 `newest`，每条间隔一个采样周期。
    fn conns(newest: i64, values: &[Option<i64>]) -> Vec<ConnSample> {
        values
            .iter()
            .enumerate()
            .map(|(index, value)| ConnSample {
                ts: newest - index as i64 * SAMPLE_INTERVAL_SECS,
                conn_count: *value,
            })
            .collect()
    }

    #[test]
    fn three_spikes_over_baseline_trigger_with_correct_multiple() {
        let samples = conns(1_000_020, &[Some(400), Some(380), Some(320)]);
        let hit = conn_spike(&samples, Some(100.0)).expect("3 个 4 倍样本必须触发");
        assert_eq!(hit.current, 400);
        assert_eq!(hit.baseline, 100.0);
        assert!((hit.multiple - 4.0).abs() < f64::EPSILON);
    }

    /// 基线 100、3 个样本 300：恰好等于 3 倍边界也必须触发，倍率是 3.0。
    #[test]
    fn exactly_three_times_the_baseline_triggers_with_correct_multiple() {
        let samples = conns(1_000_020, &[Some(300), Some(300), Some(300)]);
        let hit = conn_spike(&samples, Some(100.0)).expect("== 3 倍边界必须触发");
        assert_eq!(hit.current, 300);
        assert_eq!(hit.baseline, 100.0);
        assert!((hit.multiple - 3.0).abs() < f64::EPSILON);

        let just_below = conns(1_000_020, &[Some(299), Some(300), Some(300)]);
        assert_eq!(conn_spike(&just_below, Some(100.0)), None);
    }

    #[test]
    fn two_spikes_do_not_trigger() {
        assert_eq!(
            conn_spike(&conns(1_000_020, &[Some(400), Some(400)]), Some(100.0)),
            None
        );
        assert_eq!(conn_spike(&[], Some(100.0)), None);
    }

    #[test]
    fn null_conn_sample_breaks_the_streak() {
        assert_eq!(
            conn_spike(
                &conns(1_000_020, &[Some(400), None, Some(400)]),
                Some(100.0)
            ),
            None
        );
    }

    #[test]
    fn baseline_below_ten_does_not_trigger() {
        assert_eq!(conn_spike(&conns(1_000_020, &[Some(400); 3]), None), None);
        assert_eq!(
            conn_spike(&conns(1_000_020, &[Some(400); 3]), Some(9.9)),
            None
        );
    }

    #[test]
    fn absolute_floor_of_fifty_applies_to_low_baselines() {
        // 基线 10 → 3 倍=30，但绝对下限是 50：49 不触发、50 触发。
        assert_eq!(
            conn_spike(&conns(1_000_020, &[Some(49); 3]), Some(10.0)),
            None
        );
        let hit = conn_spike(&conns(1_000_020, &[Some(50); 3]), Some(10.0)).expect("50 是下限本身");
        assert!((hit.multiple - 5.0).abs() < f64::EPSILON);
    }

    #[test]
    fn every_sample_must_meet_the_multiple() {
        // 基线 20 → 阈值 60；59 不触发。
        assert_eq!(
            conn_spike(
                &conns(1_000_020, &[Some(100), Some(59), Some(100)]),
                Some(20.0)
            ),
            None
        );
        assert!(conn_spike(
            &conns(1_000_020, &[Some(100), Some(60), Some(100)]),
            Some(20.0)
        )
        .is_some());
    }

    /// 基线窗口锚定**最新样本 ts**，固定落在 3 个暴涨样本之前 30 分钟。
    ///
    /// 旧实现用墙钟 `now` 对齐；检测比最新采样晚 1–2 分钟时窗口整体后移，
    /// 会把最老（甚至两个）尖峰算进分母。这里直接用样本 ts 断言窗口边界，
    /// 不传 `now`，从规则层就消除相位。
    #[test]
    fn baseline_window_excludes_the_three_spike_samples() {
        let newest = 1_000_020;
        let spikes = conns(newest, &[Some(300), Some(300), Some(300)]);
        let (since, until) = conn_baseline_window(&spikes).expect("3 个样本足够计算窗口");
        assert_eq!(
            until,
            newest - 2 * SAMPLE_INTERVAL_SECS,
            "基线截止到最老尖峰样本之前，不能包含任何尖峰"
        );
        assert_eq!(since, until - CONN_BASELINE_SECS);
        assert_eq!(until - since, 1_800, "基线窗口固定 30 分钟");
    }

    #[test]
    fn baseline_window_requires_three_samples() {
        assert_eq!(conn_baseline_window(&[]), None);
        assert_eq!(
            conn_baseline_window(&conns(1_000_020, &[Some(300), Some(300)])),
            None,
            "不足 3 个样本时没有可判定的暴涨窗口"
        );
    }

    /// 样本 ts 才是锚点：最新样本不同，窗口随之后移，与「现在几点」无关。
    #[test]
    fn baseline_window_moves_with_the_newest_sample_ts() {
        let first = conn_baseline_window(&conns(1_000_020, &[Some(300); 3])).unwrap();
        let later = conn_baseline_window(&conns(1_000_020 + SAMPLE_INTERVAL_SECS, &[Some(300); 3]))
            .unwrap();
        assert_eq!(later.0 - first.0, SAMPLE_INTERVAL_SECS);
        assert_eq!(later.1 - first.1, SAMPLE_INTERVAL_SECS);
    }
}
