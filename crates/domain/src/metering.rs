//! 计费口径：方向 → 字节数 → 节点倍率 → 整数，以及多实例的瀑布分配。
//!
//! 「计费增量」只在这里定义一次，master 落库与单测共用；这样「单向 ×1 / 双向 ×2」
//! 那类把「算哪几个方向」和「乘几倍」混在一起的写法不会重新长出来。

/// 计费方向：上行、下行或两者。
const DIRECTION_UPLOAD: &str = "upload";
const DIRECTION_DOWNLOAD: &str = "download";
const DIRECTION_BOTH: &str = "both";

/// 按方向取出参与计费的原始字节数。
///
/// 未知/空方向按 `both` 处理：套餐校验理论上已经挡住非法值，这里兜底保证
/// 计费函数对任何输入都是全函数，不会因为脏数据 panic 或漏计。
pub fn direction_bytes(uplink: u64, downlink: u64, direction: &str) -> u64 {
    match direction.trim().to_ascii_lowercase().as_str() {
        DIRECTION_UPLOAD => uplink,
        DIRECTION_DOWNLOAD => downlink,
        _ => uplink.saturating_add(downlink),
    }
}

/// 计费增量 = 方向字节数 × 节点倍率，四舍五入到整数。
///
/// 倍率来自绑卡时冻结的 `user_packages.node_ratio`（不是套餐模板现值）。
/// 非法倍率（NaN / 负数 / 无穷）按 0 处理；正常校验下不会出现。
pub fn weighted_bytes(uplink: u64, downlink: u64, direction: &str, node_ratio: f64) -> u64 {
    if !node_ratio.is_finite() || node_ratio < 0.0 {
        return 0;
    }
    let raw = direction_bytes(uplink, downlink, direction) as f64;
    // Rust 的 f64 -> u64 转换是饱和的；极大倍率不会回绕成小数。
    (raw * node_ratio).round() as u64
}

/// 参与瀑布分配的一张套餐实例。
#[derive(Debug, Clone, PartialEq)]
pub struct BillableInstance {
    pub id: String,
    pub used_bytes: i64,
    /// 生效额度：`quota_override` 优先，其次套餐模板额度；`None` / `0` 表示不限。
    pub quota_bytes: Option<i64>,
    pub direction: String,
    pub node_ratio: f64,
}

impl BillableInstance {
    /// 还能再扣多少字节；`None` 表示不限（永远填不满）。
    pub fn remaining(&self) -> Option<u64> {
        match self.quota_bytes {
            Some(quota) if quota > 0 => Some(quota.saturating_sub(self.used_bytes).max(0) as u64),
            _ => None,
        }
    }

    /// 这张实例是否还能继续扣费（不限额度也算）。
    pub fn is_fillable(&self) -> bool {
        self.remaining() != Some(0)
    }
}

/// 本轮计费用的 (方向, 节点倍率)：取第一张还能继续扣费的实例。
///
/// 第一张卡用尽后，后续流量自然改用下一张卡的快照倍率；全部用尽时退回
/// 1 倍双向（仍会累加用户总用量，只是不再往实例上写）。
pub fn billing_terms(instances: &[BillableInstance]) -> (&str, f64) {
    instances
        .iter()
        .find(|instance| instance.is_fillable())
        .map(|instance| (instance.direction.trim(), instance.node_ratio))
        .unwrap_or((DIRECTION_BOTH, 1.0))
}

/// 瀑布分配：按给定顺序（调用方按 `created_at` 排好）依次填满实例。
///
/// 返回 `(instance_id, 本次增量)`，只包含真正分到钱的实例。额度为 `None`
/// 或 `0`（显式不限）的实例会一口气吃掉剩余全部。所有实例都用尽时返回的
/// 总额小于 `amount`——溢出的部分不再落到任何实例上。
pub fn waterfall(amount: u64, instances: &[BillableInstance]) -> Vec<(String, u64)> {
    let mut remaining = amount;
    let mut allocations = Vec::new();
    for instance in instances {
        if remaining == 0 {
            break;
        }
        let take = match instance.remaining() {
            Some(capacity) => remaining.min(capacity),
            None => remaining,
        };
        if take == 0 {
            continue;
        }
        remaining -= take;
        allocations.push((instance.id.clone(), take));
    }
    allocations
}

/// 把一条流量的计费字节依次落到各套餐实例：**每张实例用自己的方向与倍率**
/// 只承担它还放得下的部分（不再整份沿用第一张卡的倍率）。返回
/// `(用户/日账本用的加权字节, 各实例分配)`；各分配之和通常小于等于总加权
/// 字节（额度全部用尽后，溢出部分仍按最后一张被扣满卡的倍率计入用户总量，
/// 与旧口径「没有可用卡时溢出仍累加用户总量」保持连续）。
pub fn allocate_billing(
    uplink: u64,
    downlink: u64,
    instances: &[BillableInstance],
) -> (u64, Vec<(String, u64)>) {
    if instances.is_empty() || instances.iter().all(|item| !item.is_fillable()) {
        // 没有任何可扣费实例：沿用旧行为的 1 倍双向兜底（只累加用户总量）。
        return (
            weighted_bytes(uplink, downlink, DIRECTION_BOTH, 1.0),
            Vec::new(),
        );
    }

    let mut rem_up = uplink;
    let mut rem_down = downlink;
    let mut total: u64 = 0;
    let mut allocations: Vec<(String, u64)> = Vec::new();
    // 额度用尽后仍剩余的流量按**方向**分别记录覆盖它的卡条款：上行 / 下行
    // 可能由不同方向的卡覆盖（例如上行卡 + 下行卡各扣满 100），只记最后
    // 一张卡的单一方向会把另一个方向的溢出整个丢掉（或错乘另一张卡的倍率）。
    // 下标 0 = 上行，1 = 下行；`None` 表示没有任何卡覆盖该方向（与旧口径
    // 「最后一张卡不含该方向」一样不计该方向的溢出）。
    let mut overflow_terms: [Option<f64>; 2] = [None, None];

    for instance in instances {
        if rem_up == 0 && rem_down == 0 {
            break;
        }
        // `None` = 不限量：能吃掉本次剩余的全部计费字节（不能当成 0 跳过）。
        let capacity = instance.remaining().unwrap_or(u64::MAX);
        if capacity == 0 {
            continue;
        }
        let direction = instance.direction.trim().to_ascii_lowercase();
        let ratio = instance.node_ratio;
        let billable = weighted_bytes(rem_up, rem_down, &direction, ratio);
        if billable == 0 {
            // 这张卡的方向不包含剩余字节（例如上行专用卡只剩下行）。留给
            // 后续能计费的卡，而不是把 0 当成「已经用完」。
            continue;
        }
        if billable <= capacity {
            allocations.push((instance.id.clone(), billable));
            total = total.saturating_add(billable);
            let raw_billable = direction_bytes(rem_up, rem_down, &direction);
            consume_billable(&mut rem_up, &mut rem_down, &direction, raw_billable);
            continue;
        }

        // 这张卡只能吃下剩余额度：按它自己的倍率把「容量」换算回原始计费
        // 字节并消费，剩余流量交给下一张卡（下一张有自己的倍率/方向）。
        allocations.push((instance.id.clone(), capacity));
        total = total.saturating_add(capacity);
        if ratio.is_finite() && ratio > 0.0 {
            let raw_billable = direction_bytes(rem_up, rem_down, &direction);
            let consume = ((capacity as f64 / ratio).ceil() as u64).min(raw_billable);
            consume_billable(&mut rem_up, &mut rem_down, &direction, consume);
        }
        if covers_direction(&direction, DIRECTION_UPLOAD) {
            overflow_terms[0] = Some(ratio);
        }
        if covers_direction(&direction, DIRECTION_DOWNLOAD) {
            overflow_terms[1] = Some(ratio);
        }
    }

    if rem_up != 0 || rem_down != 0 {
        if let Some(ratio) = overflow_terms[0] {
            total = total.saturating_add(weighted_bytes(rem_up, 0, DIRECTION_UPLOAD, ratio));
        }
        if let Some(ratio) = overflow_terms[1] {
            total = total.saturating_add(weighted_bytes(0, rem_down, DIRECTION_DOWNLOAD, ratio));
        }
    }
    (total, allocations)
}

/// 一张卡的计费方向是否覆盖给定的原始方向（`both` / 未知按双向兜底）。
fn covers_direction(direction: &str, target: &str) -> bool {
    match direction.trim().to_ascii_lowercase().as_str() {
        DIRECTION_UPLOAD => target == DIRECTION_UPLOAD,
        DIRECTION_DOWNLOAD => target == DIRECTION_DOWNLOAD,
        _ => true,
    }
}

/// 从上下行剩余字节中扣掉 `billable` 个「计费方向字节」。
///
/// `both` 按当前上下行比例扣（先算上行份额，余数归下行），避免每次都把
/// 上行先吃光造成后续卡方向判断漂移。
fn consume_billable(rem_up: &mut u64, rem_down: &mut u64, direction: &str, billable: u64) {
    let direction = direction.trim().to_ascii_lowercase();
    match direction.as_str() {
        DIRECTION_UPLOAD => {
            *rem_up = rem_up.saturating_sub(billable.min(*rem_up));
        }
        DIRECTION_DOWNLOAD => {
            *rem_down = rem_down.saturating_sub(billable.min(*rem_down));
        }
        _ => {
            let total_remaining = rem_up.saturating_add(*rem_down);
            if billable >= total_remaining {
                *rem_up = 0;
                *rem_down = 0;
                return;
            }
            if total_remaining == 0 {
                return;
            }
            let take_up = ((*rem_up as u128 * billable as u128 + (total_remaining as u128) / 2)
                / total_remaining as u128) as u64;
            let take_up = take_up.min(*rem_up).min(billable);
            let take_down = billable.saturating_sub(take_up).min(*rem_down);
            *rem_up -= take_up;
            *rem_down -= take_down;
            let remainder = billable.saturating_sub(take_up + take_down).min(*rem_up);
            *rem_up -= remainder;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instance(id: &str, used: i64, quota: Option<i64>) -> BillableInstance {
        BillableInstance {
            id: id.into(),
            used_bytes: used,
            quota_bytes: quota,
            direction: "both".into(),
            node_ratio: 1.0,
        }
    }

    #[test]
    fn direction_selects_the_right_bytes() {
        assert_eq!(direction_bytes(1000, 500, "both"), 1500);
        assert_eq!(direction_bytes(1000, 500, "upload"), 1000);
        assert_eq!(direction_bytes(1000, 500, "download"), 500);
        assert_eq!(direction_bytes(1000, 500, " UPLOAD "), 1000);
        // 脏数据按 both 兜底，不 panic。
        assert_eq!(direction_bytes(1000, 500, "sideways"), 1500);
    }

    #[test]
    fn weighting_multiplies_then_rounds() {
        // 1000 + 500 = 1500，× 2.0 = 3000
        assert_eq!(weighted_bytes(1000, 500, "both", 2.0), 3000);
        // 只有上行参与：1000 × 2.0
        assert_eq!(weighted_bytes(1000, 500, "upload", 2.0), 2000);
        // 只有下行参与：500 × 2.0
        assert_eq!(weighted_bytes(1000, 500, "download", 2.0), 1000);
        // 1.5 倍四舍五入：4.5 → 5，1.5 → 2，2.5 → 3
        assert_eq!(weighted_bytes(3, 0, "upload", 1.5), 5);
        assert_eq!(weighted_bytes(1, 0, "both", 1.5), 2);
        assert_eq!(weighted_bytes(5, 0, "upload", 0.5), 3);
        assert_eq!(weighted_bytes(1000, 500, "both", 1.0), 1500);
    }

    #[test]
    fn invalid_ratio_never_panics() {
        assert_eq!(weighted_bytes(1000, 500, "both", f64::NAN), 0);
        assert_eq!(weighted_bytes(1000, 500, "both", f64::INFINITY), 0);
        assert_eq!(weighted_bytes(1000, 500, "both", -1.0), 0);
        assert_eq!(weighted_bytes(0, 0, "both", 2.0), 0);
    }

    #[test]
    fn waterfall_fills_instances_in_order() {
        let first = instance("a", 0, Some(1000));
        let second = instance("b", 0, Some(5000));

        assert_eq!(
            waterfall(3000, &[first.clone(), second.clone()]),
            vec![("a".to_string(), 1000), ("b".to_string(), 2000)]
        );
        // 第一张已用 400 / 1000，只剩 600 容量。
        let partly_used = instance("a", 400, Some(1000));
        assert_eq!(
            waterfall(1000, &[partly_used, second.clone()]),
            vec![("a".to_string(), 600), ("b".to_string(), 400)]
        );
        // 不限额度（None 或 0）的第一张吃掉全部。
        assert_eq!(
            waterfall(3000, &[instance("a", 0, None), second.clone()]),
            vec![("a".to_string(), 3000)]
        );
        assert_eq!(
            waterfall(3000, &[instance("a", 99999, Some(0)), second]),
            vec![("a".to_string(), 3000)]
        );
    }

    #[test]
    fn waterfall_skips_exhausted_and_leaves_overflow_unallocated() {
        let exhausted = instance("a", 1000, Some(1000));
        let second = instance("b", 0, Some(500));

        // a 已满 → 直接填 b；b 只有 500 容量，剩下 500 不再分配。
        assert_eq!(
            waterfall(1000, &[exhausted, second.clone()]),
            vec![("b".to_string(), 500)]
        );
        assert!(waterfall(0, &[second]).is_empty());
        assert!(waterfall(
            100,
            &[instance("a", 10, Some(10)), instance("b", 5, Some(5))]
        )
        .is_empty());
    }

    #[test]
    fn billing_terms_use_first_fillable_instance() {
        let exhausted = BillableInstance {
            direction: "upload".into(),
            node_ratio: 9.0,
            ..instance("a", 1000, Some(1000))
        };
        let active = BillableInstance {
            direction: "download".into(),
            node_ratio: 2.5,
            ..instance("b", 0, Some(1000))
        };
        let unlimited = instance("c", 0, None);

        let mixed = [exhausted.clone(), active.clone()];
        let (direction, ratio) = billing_terms(&mixed);
        assert_eq!(direction, "download");
        assert_eq!(ratio, 2.5);

        let only_unlimited = [unlimited];
        let (direction, ratio) = billing_terms(&only_unlimited);
        assert_eq!(direction, "both");
        assert_eq!(ratio, 1.0);

        // 全部用尽 → 退回 1 倍双向。
        let exhausted_only = [exhausted];
        let (direction, ratio) = billing_terms(&exhausted_only);
        assert_eq!(direction, "both");
        assert_eq!(ratio, 1.0);
        let (direction, ratio) = billing_terms(&[]);
        assert_eq!(direction, "both");
        assert_eq!(ratio, 1.0);
    }
    #[test]
    fn allocate_billing_splits_boundary_by_each_cards_own_ratio() {
        // 第一张卡只剩 500 加权额度（倍率 2），第二张卡倍率 3：同一份
        // 300+200 的流量不再整份按第一张的 2 倍算，而是按两张卡各自倍率拆分。
        let first = BillableInstance {
            id: "a".into(),
            used_bytes: 1000,
            quota_bytes: Some(1000),
            direction: "both".into(),
            node_ratio: 2.0,
        };
        let second = BillableInstance {
            id: "b".into(),
            used_bytes: 0,
            quota_bytes: Some(10_000),
            direction: "both".into(),
            node_ratio: 3.0,
        };
        // 用一张只剩 500 的实例：额度 500、已用 0（更直观）。
        let mut half = first.clone();
        half.quota_bytes = Some(500);
        half.used_bytes = 0;
        half.node_ratio = 2.0;
        let (weighted, allocations) = allocate_billing(300, 200, &[half.clone(), second.clone()]);
        // 第一张吃 500（250 原始字节），剩下 250 原始字节按第二张 3 倍 = 750。
        assert_eq!(
            allocations,
            vec![("a".to_string(), 500), ("b".to_string(), 750)]
        );
        assert_eq!(weighted, 1250);

        // 单卡 + 额度用尽时，溢出仍按该卡倍率累加用户总量（与旧回归一致）。
        let (weighted, allocations) = allocate_billing(300, 200, &[half]);
        assert_eq!(allocations, vec![("a".to_string(), 500)]);
        assert_eq!(
            weighted, 1000,
            "溢出按第一张（唯一一张）的 2 倍计入用户总量"
        );

        // 没有可扣费实例 → 旧兜底 1 倍双向，不分配。
        let exhausted = BillableInstance {
            id: "x".into(),
            used_bytes: 100,
            quota_bytes: Some(100),
            direction: "both".into(),
            node_ratio: 9.0,
        };
        let (weighted, allocations) = allocate_billing(100, 50, &[exhausted]);
        assert_eq!(allocations, Vec::<(String, u64)>::new());
        assert_eq!(weighted, 150, "无可用卡时退回 1 倍双向");
    }

    #[test]
    fn allocate_billing_respects_each_direction() {
        // 第一张只计上传（倍率 2），额度 100；第二张双向倍率 1，吃剩余字节。
        let upload_only = BillableInstance {
            id: "up".into(),
            used_bytes: 0,
            quota_bytes: Some(100),
            direction: "upload".into(),
            node_ratio: 2.0,
        };
        let both = BillableInstance {
            id: "both".into(),
            used_bytes: 0,
            quota_bytes: Some(10_000),
            direction: "both".into(),
            node_ratio: 1.0,
        };
        let (weighted, allocations) = allocate_billing(100, 50, &[upload_only, both]);
        // 上传 50 字节 ×2 =100 填满第一张；剩余 50 上传 + 50 下载给第二张 =100。
        assert_eq!(
            allocations,
            vec![("up".to_string(), 100), ("both".to_string(), 100)]
        );
        assert_eq!(weighted, 200);
    }

    #[test]
    fn allocate_billing_keeps_overflow_terms_per_direction() {
        // A 只计上行、B 只计下行，各 100 额度：A 吃 100 上行、B 吃 100 下行，
        // 剩余 up=100 / down=100 应分别按 A / B 的条款（倍率 1）计 200，
        // 而不是只按最后一张卡的方向计 100。
        let upload_only = BillableInstance {
            id: "up".into(),
            used_bytes: 0,
            quota_bytes: Some(100),
            direction: "upload".into(),
            node_ratio: 1.0,
        };
        let download_only = BillableInstance {
            id: "down".into(),
            used_bytes: 0,
            quota_bytes: Some(100),
            direction: "download".into(),
            node_ratio: 1.0,
        };
        let (weighted, allocations) = allocate_billing(200, 200, &[upload_only, download_only]);
        assert_eq!(
            allocations,
            vec![("up".to_string(), 100), ("down".to_string(), 100)]
        );
        assert_eq!(
            weighted, 400,
            "各卡已分配 200 + 剩余 up100/down100 各按覆盖它的卡计 200"
        );
    }

    #[test]
    fn allocate_billing_upload_only_followed_by_both_keeps_both_overflow() {
        // A 上行专用（倍率 2、额度 100）先扣满 100 加权（50 原始上行），
        // B 双向（倍率 1、额度 100）再扣满 100 加权（100 原始字节）；
        // 溢出同时含上下行共 250 原始字节，必须分别按覆盖方向的最后一张卡
        // （B 的双向 1 倍）计入，不能丢下行。
        let upload_only = BillableInstance {
            id: "up".into(),
            used_bytes: 0,
            quota_bytes: Some(100),
            direction: "upload".into(),
            node_ratio: 2.0,
        };
        let both = BillableInstance {
            id: "both".into(),
            used_bytes: 0,
            quota_bytes: Some(100),
            direction: "both".into(),
            node_ratio: 1.0,
        };
        let (weighted, allocations) = allocate_billing(200, 200, &[upload_only, both]);
        assert_eq!(
            allocations,
            vec![("up".to_string(), 100), ("both".to_string(), 100)]
        );
        assert_eq!(
            weighted, 450,
            "溢出的 up/down 都应按 B 的双向条款计入：A 100 + B 100 + 溢出 250"
        );
    }
}
