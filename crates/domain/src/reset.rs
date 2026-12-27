//! 每日重置：把「重置日命中今天」的套餐实例清零，并回冲用户总用量。
//!
//! 调度器每小时调用一次 [`run_daily_reset`]；它同时是测试入口，所以这里不依赖
//! tokio 定时器。幂等由数据库里的 `last_reset_at` 水位保证：同一 UTC+8 自然日内
//! 重复调用不会二次清零（见 [`crate::repo::user_packages::apply_daily_reset`]）。
//!
//! 主控可能在重置日整天停机。启动（以及每轮扫描）时先跑
//! [`run_reset_catch_up`]：按每个 `reset_day` 找到最近一个已经过去的重置日，
//! 只补跑一次并把水位写成当前时刻。错过多个月也只补最近一次，不会逐月回放，
//! 也不会重复扣减。

use sqlx::SqlitePool;

use crate::repo;
use crate::time;

/// 一轮重置的结果；调度器拿它决定是否打日志，测试拿它断言。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResetReport {
    /// 本轮真正被清零的实例数。
    pub instances: i64,
    /// 从 `users.used_bytes` 扣掉的字节总数。
    pub deducted_bytes: i64,
}

impl ResetReport {
    fn merge(&mut self, other: Self) {
        self.instances = self.instances.saturating_add(other.instances);
        self.deducted_bytes = self.deducted_bytes.saturating_add(other.deducted_bytes);
    }
}

/// 某个 `reset_day` 最近一次（含今天）应触发的重置日。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResetDue {
    /// UTC+8 自然日序号（1970-01-01 为第 0 天）。
    pub day: i64,
    /// 该自然日 00:00:00（UTC+8）的 Unix 秒。
    pub start: i64,
    /// 下一个自然日 00:00:00（UTC+8），即 `[start, end)` 的右边界。
    pub end: i64,
}

/// `reset_day` 的最近一次应触发日（今天或更早）。
///
/// `reset_day = 29/30/31` 先压到当月最后一天；如果本月还没到这一天，就回退到
/// 上个月的同一条规则。返回值只用于「补跑」判定，调用方仍需跳过 `day` 等于
/// 今天的情况——当天由常规扫描负责。
pub fn latest_due_reset(now: i64, reset_day: i64) -> Option<ResetDue> {
    if !(1..=31).contains(&reset_day) {
        return None;
    }

    let today = time::business_day(now);
    let (_, _, today_of_month) = time::business_ymd(now);
    let current_month_first = today - (i64::from(today_of_month) - 1);
    let current_days = i64::from(time::business_days_in_month(now));
    let current_due = current_month_first + reset_day.min(current_days) - 1;

    let day = if current_due <= today {
        current_due
    } else {
        let previous_last = current_month_first - 1;
        let previous_days = i64::from(time::business_days_in_month(time::business_day_start(
            previous_last,
        )));
        let previous_first = previous_last - (previous_days - 1);
        previous_first + reset_day.min(previous_days) - 1
    };

    let start = time::business_day_start(day);
    Some(ResetDue {
        day,
        start,
        end: start + time::SECONDS_PER_DAY,
    })
}

/// 修改 `reset_day` 时要同步的重置水位。
///
/// 返回 `Some(watermark)` 表示应把 `last_reset_at` 推进到该值；`None` 表示这次
/// 更新没有改重置日（例如只改额度 / 到期时间，或 `reset_day` 原值回传），
/// 水位必须保持不动。
///
/// 为什么同步水位：补跑按「新 `reset_day` 最近一次已过去的重置日」查
/// `last_reset_at < due.start`。把重置日改小（例如 15 → 5）后，新的最近重置日
/// 可能刚好落在旧水位之后，下一轮扫描就会把它当成「错过」而立即清空用量。
/// 修改时把水位推进到 `now`，表示当前周期到此为止已经结算，下一次只会在新的
/// 重置日真正到来时触发。若原水位已经晚于 `now`（保留已经发生的当前周期），
/// 不回退水位。
pub fn reset_day_change_watermark(
    previous_reset_day: Option<i64>,
    next_reset_day: Option<i64>,
    last_reset_at: Option<i64>,
    now: i64,
) -> Option<i64> {
    if next_reset_day.is_none() || next_reset_day == previous_reset_day {
        return None;
    }
    Some(last_reset_at.map_or(now, |watermark| watermark.max(now)))
}

/// 今天（UTC+8）该触发的 `reset_day` 集合。
///
/// `reset_day = 29/30/31` 在小月压到当月最后一天：所以「今天是月末最后一天」
/// 时可能同时命中多个 reset_day（例如 2 月 28 日对应 28/29/30/31）。
/// 这个集合直接作为 `user_packages.reset_day IN (...)` 的过滤条件。
pub fn reset_days_due_on(now: i64) -> Vec<i64> {
    let (_, _, today) = time::business_ymd(now);
    let last_day = time::business_days_in_month(now);
    (1..=31i64)
        .filter(|reset_day| (*reset_day).min(last_day as i64) == today as i64)
        .collect()
}

/// 执行一次日重置扫描。
///
/// `now` 是判断「今天」的唯一依据（UTC+8 自然日），也是写进 `last_reset_at` 的水位。
/// 返回实际清零的实例数与扣减总额；没有命中时返回全 0，不报错。
pub async fn run_daily_reset(pool: &SqlitePool, now: i64) -> anyhow::Result<ResetReport> {
    let today = time::business_day(now);
    let day_start = time::business_day_start(today);
    let day_end = day_start + time::SECONDS_PER_DAY;

    let due_reset_days = reset_days_due_on(now);
    let candidates =
        repo::user_packages::list_reset_candidates(pool, &due_reset_days, now, day_start, day_end)
            .await?;
    let (instances, deducted_bytes) =
        repo::user_packages::apply_daily_reset(pool, &candidates, now, day_start, day_end).await?;

    Ok(ResetReport {
        instances,
        deducted_bytes,
    })
}

/// 补跑最近一次已错过的重置日（主控停机跨过重置日后的兜底）。
///
/// 对每个仍在使用的 `reset_day`：
/// * 算出最近一个「已经过去」的重置日（`due.day < today`）；
/// * 只挑水位早于该重置日的 active 实例；
/// * 复用 [`repo::user_packages::apply_missed_reset`] 的条件 UPDATE 事务。
///
/// 今天正好是重置日时返回空：当天由 [`run_daily_reset`] 处理，避免两条路径
/// 互相争抢日志/计数。重复启动时，第一次补跑已把水位写成 `now`，第二次不再命中。
pub async fn run_reset_catch_up(pool: &SqlitePool, now: i64) -> anyhow::Result<ResetReport> {
    let today = time::business_day(now);
    let mut report = ResetReport::default();

    for reset_day in repo::user_packages::distinct_reset_days(pool).await? {
        let Some(due) = latest_due_reset(now, reset_day) else {
            continue;
        };
        if due.day >= today {
            continue;
        }

        let candidates =
            repo::user_packages::list_missed_reset_candidates(pool, reset_day, now, due.start)
                .await?;
        if candidates.is_empty() {
            continue;
        }

        let (instances, deducted_bytes) =
            repo::user_packages::apply_missed_reset(pool, &candidates, now, due.start).await?;
        if instances > 0 {
            tracing::info!(
                reset_day,
                due_day = due.day,
                instances,
                deducted_bytes,
                "补跑错过的月度重置"
            );
        }
        report.merge(ResetReport {
            instances,
            deducted_bytes,
        });
    }

    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::models::Package;
    use crate::repo::{packages, user_packages, users};
    use crate::Db;

    fn at(rfc3339: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(rfc3339)
            .unwrap()
            .timestamp()
    }

    async fn setup() -> Db {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        db.migrate().await.unwrap();
        db
    }

    async fn new_user(db: &Db, username: &str, used_bytes: i64) -> (String, Package) {
        let user = users::create(
            &db.pool,
            users::NewUser {
                username: username.into(),
                password: "password123".into(),
                role: "user".into(),
                quota_bytes: None,
                rule_template_id: None,
                subscription_template_id: None,
            },
        )
        .await
        .unwrap();
        users::add_used_bytes(&db.pool, &user.id, used_bytes)
            .await
            .unwrap();
        let package = packages::create(
            &db.pool,
            packages::NewPackage {
                name: "月卡".into(),
                quota_bytes: Some(10_000),
                period_days: None,
                direction: "both".into(),
                node_ratio: 1.0,
                rule_template_id: None,
                subscription_template_id: None,

                speed_limit_kbps: None,
                node_ids: None,
            },
        )
        .await
        .unwrap();
        (user.id, package)
    }

    async fn bind(
        db: &Db,
        user_id: &str,
        package: &Package,
        reset_day: Option<i64>,
        used_bytes: i64,
    ) -> String {
        bind_with_expiry(db, user_id, package, reset_day, used_bytes, None).await
    }

    async fn bind_with_expiry(
        db: &Db,
        user_id: &str,
        package: &Package,
        reset_day: Option<i64>,
        used_bytes: i64,
        expires_at: Option<i64>,
    ) -> String {
        let view = user_packages::create(
            &db.pool,
            user_id,
            user_packages::NewUserPackage {
                package_id: package.id.clone(),
                quota_override: None,
                expires_at,
                reset_day,
            },
            package,
        )
        .await
        .unwrap();
        if used_bytes > 0 {
            user_packages::set_used_bytes(&db.pool, &view.id, used_bytes)
                .await
                .unwrap();
        }
        view.id
    }

    async fn user_used(db: &Db, user_id: &str) -> i64 {
        users::find_by_id(&db.pool, user_id)
            .await
            .unwrap()
            .used_bytes
    }

    async fn instance_used(db: &Db, id: &str) -> i64 {
        user_packages::find_view_by_id(&db.pool, id)
            .await
            .unwrap()
            .unwrap()
            .used_bytes
    }

    async fn spend(db: &Db, user_id: &str, instance_id: &str, bytes: i64) {
        user_packages::set_used_bytes(&db.pool, instance_id, bytes)
            .await
            .unwrap();
        users::add_used_bytes(&db.pool, user_id, bytes)
            .await
            .unwrap();
    }

    async fn change_reset_day(db: &Db, instance_id: &str, reset_day: i64, now: i64) {
        user_packages::update_at(
            &db.pool,
            instance_id,
            user_packages::UpdateUserPackage {
                reset_day: crate::models::Patch::Value(reset_day),
                ..Default::default()
            },
            now,
        )
        .await
        .unwrap()
        .unwrap();
    }

    #[test]
    fn reset_day_change_watermark_only_moves_on_real_change() {
        let now = 1_000;
        assert_eq!(
            reset_day_change_watermark(Some(15), Some(5), Some(500), now),
            Some(now)
        );
        assert_eq!(
            reset_day_change_watermark(Some(5), Some(15), None, now),
            Some(now)
        );
        assert_eq!(
            reset_day_change_watermark(None, Some(5), None, now),
            Some(now)
        );
        assert_eq!(
            reset_day_change_watermark(Some(15), Some(15), Some(500), now),
            None,
            "重置日没变时不能推进水位，否则正常的到期重置会被推迟"
        );
        assert_eq!(
            reset_day_change_watermark(Some(15), None, Some(500), now),
            None,
            "清空重置日不需要水位"
        );
        assert_eq!(
            reset_day_change_watermark(Some(15), Some(5), Some(2_000), now),
            Some(2_000),
            "已经发生的当前周期水位不能回退"
        );
    }

    #[test]
    fn reset_day_clamps_to_the_last_day_of_short_months() {
        // 普通月份：只有当天命中。
        assert_eq!(reset_days_due_on(at("2026-11-05T12:00:00+08:00")), vec![5]);

        // 平年 2 月最后一天：28/29/30/31 全部压到 28。
        assert_eq!(
            reset_days_due_on(at("2023-02-28T12:00:00+08:00")),
            vec![28, 29, 30, 31]
        );
        // 闰年 2 月 29 日：29/30/31 压到 29。
        assert_eq!(
            reset_days_due_on(at("2024-02-29T12:00:00+08:00")),
            vec![29, 30, 31]
        );
        // 30 天的小月：31 压到 30。
        assert_eq!(
            reset_days_due_on(at("2024-04-30T12:00:00+08:00")),
            vec![30, 31]
        );
        // 大月月末仍然只有 31。
        assert_eq!(reset_days_due_on(at("2024-12-31T12:00:00+08:00")), vec![31]);
        // 小月的普通日期（离月末很远）不该被任何 29/30/31 误命中。
        assert_eq!(reset_days_due_on(at("2023-02-27T12:00:00+08:00")), vec![27]);
    }

    #[test]
    fn latest_due_reset_handles_month_boundaries_and_clamping() {
        let day_of = |rfc3339: &str| time::business_day(at(rfc3339));

        // 本月已经过了 15 号：最近一次是本月 15 号。
        assert_eq!(
            latest_due_reset(at("2026-11-20T12:00:00+08:00"), 15)
                .unwrap()
                .day,
            day_of("2026-11-15T12:00:00+08:00")
        );
        // 本月还没到 25 号：回退到上月 25 号。
        assert_eq!(
            latest_due_reset(at("2026-11-20T12:00:00+08:00"), 25)
                .unwrap()
                .day,
            day_of("2026-10-25T12:00:00+08:00")
        );
        // 2 月 27 日时 31 号还没到：最近一次是 1 月 31 日。
        assert_eq!(
            latest_due_reset(at("2023-02-27T12:00:00+08:00"), 31)
                .unwrap()
                .day,
            day_of("2023-01-31T12:00:00+08:00")
        );
        // 平年 2 月 28 日：31 号压到 28 号，就是今天。
        assert_eq!(
            latest_due_reset(at("2023-02-28T12:00:00+08:00"), 31)
                .unwrap()
                .day,
            day_of("2023-02-28T12:00:00+08:00")
        );
        // 闰年 3 月 1 日：最近一次是 2 月 29 日（压到月末）。
        assert_eq!(
            latest_due_reset(at("2024-03-01T00:30:00+08:00"), 31)
                .unwrap()
                .day,
            day_of("2024-02-29T12:00:00+08:00")
        );
        // 非法 reset_day 不参与补跑。
        assert!(latest_due_reset(at("2026-11-20T12:00:00+08:00"), 0).is_none());
        assert!(latest_due_reset(at("2026-11-20T12:00:00+08:00"), 32).is_none());
    }

    /// 停机两天、跨月启动：1 号的重置日被错过，启动时补跑一次；
    /// 再次启动不会重复扣减。
    #[tokio::test]
    async fn catch_up_after_missing_reset_day_across_month_boundary() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "erin", 5000).await;
        let due = bind(&db, &user_id, &package, Some(1), 3000).await;

        // 1 月 1 日正常重置，建立水位。
        let january = run_daily_reset(&db.pool, at("2026-01-01T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(january.instances, 1);
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);

        // 重置后继续产生用量，主控 1 月 31 日到 2 月 2 日停机，错过 2 月 1 日。
        user_packages::set_used_bytes(&db.pool, &due, 1500)
            .await
            .unwrap();
        users::add_used_bytes(&db.pool, &user_id, 1500)
            .await
            .unwrap();
        assert_eq!(user_used(&db, &user_id).await, 3500);

        let now = at("2026-02-02T09:00:00+08:00");
        let report = run_reset_catch_up(&db.pool, now).await.unwrap();
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 1500
            }
        );
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &due).await.unwrap(),
            Some(now),
            "补跑把水位推进到启动时刻"
        );

        // 重复启动：水位已经是 now，不再命中。
        assert_eq!(
            run_reset_catch_up(&db.pool, now).await.unwrap(),
            ResetReport::default()
        );
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 正常日子里，已经在本轮重置过的实例、以及重置日之后才绑定的新卡都不补跑。
    #[tokio::test]
    async fn catch_up_does_not_run_on_normal_days_or_for_newer_packages() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "frank", 5000).await;
        let due = bind(&db, &user_id, &package, Some(15), 3000).await;

        // 15 号正常重置。
        run_daily_reset(&db.pool, at("2026-11-15T12:00:00+08:00"))
            .await
            .unwrap();
        user_packages::set_used_bytes(&db.pool, &due, 1500)
            .await
            .unwrap();
        users::add_used_bytes(&db.pool, &user_id, 1500)
            .await
            .unwrap();
        // 重置日之后才绑定的新卡：即便没有水位也不该被当成「错过」。
        let newer = bind(&db, &user_id, &package, Some(15), 700).await;

        let now = at("2026-11-20T12:00:00+08:00");
        assert_eq!(
            run_reset_catch_up(&db.pool, now).await.unwrap(),
            ResetReport::default(),
            "20 号不是新的重置日，且 15 号已经处理过"
        );
        assert_eq!(instance_used(&db, &due).await, 1500);
        assert_eq!(instance_used(&db, &newer).await, 700);
        assert_eq!(user_used(&db, &user_id).await, 3500);

        // 常规扫描在 20 号同样不误跑。
        assert_eq!(
            run_daily_reset(&db.pool, now).await.unwrap(),
            ResetReport::default()
        );
    }

    /// 错过多个月也只补最近一次，不逐月回放、不重复扣用户总量。
    #[tokio::test]
    async fn catch_up_collapses_multiple_missed_months_into_one_reset() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "grace", 5000).await;
        let due = bind(&db, &user_id, &package, Some(1), 3000).await;

        // 最后一次成功重置在 1 月 1 日；之后 2、3 月都停机，4 月 2 日才启动。
        run_daily_reset(&db.pool, at("2026-01-01T12:00:00+08:00"))
            .await
            .unwrap();
        user_packages::set_used_bytes(&db.pool, &due, 1500)
            .await
            .unwrap();
        users::add_used_bytes(&db.pool, &user_id, 1500)
            .await
            .unwrap();
        assert_eq!(user_used(&db, &user_id).await, 3500);

        let report = run_reset_catch_up(&db.pool, at("2026-04-02T09:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 1500
            },
            "只补最近一次，不按 2/3/4 月回放三次"
        );
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);

        assert_eq!(
            run_reset_catch_up(&db.pool, at("2026-04-02T10:00:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 重置日当天不补跑：当天交给常规扫描，避免两条路径重复处理。
    #[tokio::test]
    async fn catch_up_leaves_todays_due_date_to_the_regular_scan() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "heidi", 5000).await;
        let due = bind(&db, &user_id, &package, Some(1), 3000).await;

        run_daily_reset(&db.pool, at("2026-01-01T12:00:00+08:00"))
            .await
            .unwrap();
        user_packages::set_used_bytes(&db.pool, &due, 1500)
            .await
            .unwrap();
        users::add_used_bytes(&db.pool, &user_id, 1500)
            .await
            .unwrap();

        let now = at("2026-02-01T00:30:00+08:00");
        assert_eq!(
            run_reset_catch_up(&db.pool, now).await.unwrap(),
            ResetReport::default(),
            "当天由常规扫描负责"
        );
        assert_eq!(instance_used(&db, &due).await, 1500);

        let regular = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(
            regular,
            ResetReport {
                instances: 1,
                deducted_bytes: 1500
            }
        );
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    #[tokio::test]
    async fn resets_only_today_then_is_idempotent_within_the_day() {
        let db = setup().await;
        let now = at("2026-11-15T12:00:00+08:00");
        let (user_id, package) = new_user(&db, "alice", 5000).await;

        let due = bind(&db, &user_id, &package, Some(15), 3000).await;
        let tomorrow = bind(&db, &user_id, &package, Some(16), 800).await;
        let no_reset_day = bind(&db, &user_id, &package, None, 400).await;

        // 原始状态 disabled 的实例即使命中 reset_day 也不动。
        let disabled = bind(&db, &user_id, &package, Some(15), 600).await;
        user_packages::update(
            &db.pool,
            &disabled,
            user_packages::UpdateUserPackage {
                status: Some("disabled".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let report = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 3000
            }
        );
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(
            user_used(&db, &user_id).await,
            2000,
            "用户总量扣掉被清零的部分"
        );
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &due).await.unwrap(),
            Some(now)
        );

        // 非今天的实例原样保留，也不写水位。
        assert_eq!(instance_used(&db, &tomorrow).await, 800);
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &tomorrow)
                .await
                .unwrap(),
            None
        );
        assert_eq!(instance_used(&db, &no_reset_day).await, 400);
        assert_eq!(instance_used(&db, &disabled).await, 600);

        // 同一天再跑一次：不能二次清零，也不能再扣用户总量。
        let again = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(again, ResetReport::default());
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 过期卡不参与月度重置（含 `expires_at == now` 边界）：
    /// 只有仍有效的实例会被清零并回冲用户总量。
    #[tokio::test]
    async fn expired_packages_are_not_reset() {
        let db = setup().await;
        let now = at("2026-11-15T12:00:00+08:00");
        let (user_id, package) = new_user(&db, "dave", 6000).await;

        let expired =
            bind_with_expiry(&db, &user_id, &package, Some(15), 3000, Some(now - 1)).await;
        // 边界：恰好在本轮时刻到期，按 `expires_at > now` 已不算有效。
        let boundary = bind_with_expiry(&db, &user_id, &package, Some(15), 2000, Some(now)).await;
        let valid =
            bind_with_expiry(&db, &user_id, &package, Some(15), 1000, Some(now + 3600)).await;

        let report = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 1000
            },
            "只有有效卡会被重置"
        );
        assert_eq!(
            instance_used(&db, &expired).await,
            3000,
            "过期卡用量保持原样"
        );
        assert_eq!(instance_used(&db, &boundary).await, 2000, "边界时刻已过期");
        assert_eq!(instance_used(&db, &valid).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 5000);
        for id in [&expired, &boundary] {
            assert_eq!(
                user_packages::last_reset_at(&db.pool, id).await.unwrap(),
                None,
                "过期卡不能写重置水位"
            );
        }
    }

    #[tokio::test]
    async fn deduction_saturates_at_zero() {
        let db = setup().await;
        let now = at("2026-11-15T12:00:00+08:00");
        // 用户总量小于实例用量（例如历史数据/并发扣减后），扣到 0 为止。
        let (user_id, package) = new_user(&db, "bob", 100).await;
        let due = bind(&db, &user_id, &package, Some(15), 900).await;

        let report = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(report.deducted_bytes, 900);
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 0, "不能出现负数");
    }

    #[tokio::test]
    async fn small_month_resets_on_the_clamped_last_day() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "carol", 2000).await;
        // reset_day = 31，2 月（28 天）压到 28 号。
        let clamped = bind(&db, &user_id, &package, Some(31), 1200).await;

        // 2 月 27 日不是月末，不重置。
        let before = run_daily_reset(&db.pool, at("2023-02-27T23:59:59+08:00"))
            .await
            .unwrap();
        assert_eq!(before, ResetReport::default());
        assert_eq!(instance_used(&db, &clamped).await, 1200);

        // 2 月 28 日命中（压到当月最后一天）。
        let on_last_day = run_daily_reset(&db.pool, at("2023-02-28T00:30:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            on_last_day,
            ResetReport {
                instances: 1,
                deducted_bytes: 1200
            }
        );
        assert_eq!(instance_used(&db, &clamped).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 800);

        // 3 月有 31 天，3 月 30 日不该提前重置。
        let march_30 = run_daily_reset(&db.pool, at("2023-03-30T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(march_30, ResetReport::default());
        // 3 月 31 日才是下一个重置日。
        let march_31 = run_daily_reset(&db.pool, at("2023-03-31T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(march_31.instances, 1);
    }

    /// 15 → 5：改小重置日后不能立刻把旧周期「补跑」掉；下一次 5 号仍正常重置。
    #[tokio::test]
    async fn changing_reset_day_smaller_does_not_reset_immediately() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "reset-down", 5000).await;
        let instance = bind(&db, &user_id, &package, Some(15), 3000).await;

        // 10 月 15 日正常重置，之后重新产生用量。
        assert_eq!(
            run_daily_reset(&db.pool, at("2026-10-15T12:00:00+08:00"))
                .await
                .unwrap()
                .instances,
            1
        );
        spend(&db, &user_id, &instance, 3000).await;

        let changed_at = at("2026-11-10T12:00:00+08:00");
        change_reset_day(&db, &instance, 5, changed_at).await;
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &instance)
                .await
                .unwrap(),
            Some(changed_at),
            "改重置日必须同步水位"
        );
        assert_eq!(instance_used(&db, &instance).await, 3000);
        assert_eq!(user_used(&db, &user_id).await, 5000);

        // 11 月 5 日已经过去，但那是修改前就按旧周期结算过的部分：不能补清。
        assert_eq!(
            run_reset_catch_up(&db.pool, at("2026-11-10T12:05:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(
            run_daily_reset(&db.pool, at("2026-11-10T12:10:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(instance_used(&db, &instance).await, 3000);
        assert_eq!(user_used(&db, &user_id).await, 5000);

        // 下一个 5 号（跨月）正常触发。
        let next = run_daily_reset(&db.pool, at("2026-12-05T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            next,
            ResetReport {
                instances: 1,
                deducted_bytes: 3000
            }
        );
        assert_eq!(instance_used(&db, &instance).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 5 → 15：改大后不会误补跑，但下一个 15 号仍正常重置。
    #[tokio::test]
    async fn changing_reset_day_larger_still_resets_on_the_new_day() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "reset-up", 5000).await;
        let instance = bind(&db, &user_id, &package, Some(5), 3000).await;

        assert_eq!(
            run_daily_reset(&db.pool, at("2026-11-05T12:00:00+08:00"))
                .await
                .unwrap()
                .instances,
            1
        );
        spend(&db, &user_id, &instance, 3000).await;

        let changed_at = at("2026-11-10T12:00:00+08:00");
        change_reset_day(&db, &instance, 15, changed_at).await;
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &instance)
                .await
                .unwrap(),
            Some(changed_at)
        );
        assert_eq!(
            run_reset_catch_up(&db.pool, at("2026-11-10T12:05:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(instance_used(&db, &instance).await, 3000);

        let next = run_daily_reset(&db.pool, at("2026-11-15T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            next,
            ResetReport {
                instances: 1,
                deducted_bytes: 3000
            }
        );
        assert_eq!(instance_used(&db, &instance).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 跨月修改重置日：新日期的「上一次」落在旧水位之后，也不能立刻补跑；
    /// 当月新的重置日照常触发。
    #[tokio::test]
    async fn changing_reset_day_across_month_boundary_still_triggers_next_due() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "reset-cross", 5000).await;
        let instance = bind(&db, &user_id, &package, Some(20), 3000).await;

        assert_eq!(
            run_daily_reset(&db.pool, at("2026-10-20T12:00:00+08:00"))
                .await
                .unwrap()
                .instances,
            1
        );
        spend(&db, &user_id, &instance, 3000).await;

        // 11 月 1 日改成 28 号：新规则的最近一次是 10 月 28 日（晚于旧水位
        // 10 月 20 日），没有同步水位的话这里会立刻补清。
        let changed_at = at("2026-11-01T09:00:00+08:00");
        change_reset_day(&db, &instance, 28, changed_at).await;
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &instance)
                .await
                .unwrap(),
            Some(changed_at)
        );
        assert_eq!(
            run_reset_catch_up(&db.pool, at("2026-11-01T09:05:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(
            run_daily_reset(&db.pool, at("2026-11-01T09:10:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(instance_used(&db, &instance).await, 3000);

        let next = run_daily_reset(&db.pool, at("2026-11-28T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            next,
            ResetReport {
                instances: 1,
                deducted_bytes: 3000
            }
        );
        assert_eq!(instance_used(&db, &instance).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 只改其它字段（或原值回传 reset_day）不能推进水位；正常到期照常触发。
    #[tokio::test]
    async fn unrelated_updates_keep_watermark_and_normal_reset_still_fires() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "reset-keep", 5000).await;
        let instance = bind(&db, &user_id, &package, Some(15), 3000).await;

        let last_reset = at("2026-10-15T12:00:00+08:00");
        assert_eq!(
            run_daily_reset(&db.pool, last_reset)
                .await
                .unwrap()
                .instances,
            1
        );
        spend(&db, &user_id, &instance, 3000).await;

        let edited_at = at("2026-11-10T12:00:00+08:00");
        user_packages::update_at(
            &db.pool,
            &instance,
            user_packages::UpdateUserPackage {
                quota_override: crate::models::Patch::Value(10_000),
                ..Default::default()
            },
            edited_at,
        )
        .await
        .unwrap()
        .unwrap();
        change_reset_day(&db, &instance, 15, edited_at).await;

        assert_eq!(
            user_packages::last_reset_at(&db.pool, &instance)
                .await
                .unwrap(),
            Some(last_reset),
            "没改重置日时水位必须保持原值"
        );

        let due = run_daily_reset(&db.pool, at("2026-11-15T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(
            due,
            ResetReport {
                instances: 1,
                deducted_bytes: 3000
            }
        );
        assert_eq!(instance_used(&db, &instance).await, 0);
        assert_eq!(user_used(&db, &user_id).await, 2000);
    }

    /// 原本没有重置日的卡新建重置日：同样先推进水位，下一次新重置日才触发。
    #[tokio::test]
    async fn assigning_a_reset_day_does_not_retroactively_reset() {
        let db = setup().await;
        let (user_id, package) = new_user(&db, "reset-add", 5000).await;
        let instance = bind(&db, &user_id, &package, None, 3000).await;

        let changed_at = at("2026-11-10T12:00:00+08:00");
        change_reset_day(&db, &instance, 5, changed_at).await;
        assert_eq!(
            user_packages::last_reset_at(&db.pool, &instance)
                .await
                .unwrap(),
            Some(changed_at)
        );
        assert_eq!(
            run_reset_catch_up(&db.pool, at("2026-11-10T12:05:00+08:00"))
                .await
                .unwrap(),
            ResetReport::default()
        );
        assert_eq!(instance_used(&db, &instance).await, 3000);

        let next = run_daily_reset(&db.pool, at("2026-12-05T12:00:00+08:00"))
            .await
            .unwrap();
        assert_eq!(next.instances, 1);
        assert_eq!(instance_used(&db, &instance).await, 0);
    }

    /// 并发写者持锁时重置必须等待（`BEGIN IMMEDIATE`），不能拿 DEFERRED 读完
    /// 旧快照后在 UPDATE 升级写锁时 `database is locked`；写者提交后事务内
    /// 重读到最新用量，扣减必须包含并发写者刚写入的那 1000 字节。
    #[tokio::test]
    async fn daily_reset_waits_for_concurrent_writer_and_deducts_fresh_usage() {
        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = std::env::temp_dir().join(format!(
            "pierwave-reset-concurrency-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = TempDir(dir);
        let path = dir.0.join("pierwave.db");
        let url = format!("sqlite://{}?mode=rwc", path.display());
        let db = Db::connect(&url).await.unwrap();
        db.migrate().await.unwrap();

        let now = at("2026-11-15T12:00:00+08:00");
        let (user_id, package) = new_user(&db, "writer", 5000).await;
        let due = bind(&db, &user_id, &package, Some(15), 3000).await;

        // 并发写者持有写锁：1000 字节用量（实例 3000 → 4000，用户 5000 → 6000）。
        let mut writer = crate::repo::WriteTx::begin(&db.pool).await.unwrap();
        users::add_used_bytes_in(writer.conn(), &user_id, 1000)
            .await
            .unwrap();
        user_packages::add_used_bytes_in(writer.conn(), &due, 1000)
            .await
            .unwrap();

        let pool = db.pool.clone();
        let reset = tokio::spawn(async move { run_daily_reset(&pool, now).await });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            !reset.is_finished(),
            "写者持锁时重置必须等待写锁，不能提前返回"
        );
        writer.commit().await.unwrap();
        let report = reset
            .await
            .unwrap()
            .expect("并发写者下重置不能报 database is locked / busy snapshot");
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 4000
            },
            "必须按事务内重读的最新用量扣减"
        );
        assert_eq!(instance_used(&db, &due).await, 0);
        assert_eq!(
            user_used(&db, &user_id).await,
            2000,
            "不能丢掉并发写者刚写入的 1000 字节"
        );
    }

    /// 手动「重置账户用量」后紧接实例日重置，不能二次扣减把其它卡的用量吞掉。
    ///
    /// A 用尽（100/100，reset_day=今天）+ B 有效（20/200）：旧实现手动重置只
    /// 汇总 active 卡（B=20）丢掉了 A 的 100，随后 A 的日重置再扣 100 把 B 的
    /// 20 也扣成 0。手动重置与日重置候选必须同口径（raw active 且未过期）。
    #[tokio::test]
    async fn manual_account_reset_then_daily_reset_does_not_swallow_other_cards() {
        let db = setup().await;
        let now = at("2026-11-15T12:00:00+08:00");
        let (user_id, package) = new_user(&db, "manual-reset", 0).await;
        let (_, _, today_of_month) = time::business_ymd(now);
        let exhausted = bind(
            &db,
            &user_id,
            &package,
            Some(i64::from(today_of_month)),
            10_000,
        )
        .await;
        let healthy = bind(&db, &user_id, &package, None, 20).await;
        users::add_used_bytes(&db.pool, &user_id, 10_020)
            .await
            .unwrap();

        // 手动重置：A 虽已用尽但仍是有效周期内的卡，它的用量不能从这里消失。
        let after = users::reset_account_usage(&db.pool, &user_id, now)
            .await
            .unwrap();
        assert_eq!(
            after,
            Some(10_020),
            "手动重置必须与日重置候选同口径（含已用尽的 raw active 卡）"
        );
        assert_eq!(user_used(&db, &user_id).await, 10_020);

        // 日重置只清零 A 的 10_000，B 的 20 必须保留。
        let report = run_daily_reset(&db.pool, now).await.unwrap();
        assert_eq!(
            report,
            ResetReport {
                instances: 1,
                deducted_bytes: 10_000
            }
        );
        assert_eq!(instance_used(&db, &exhausted).await, 0);
        assert_eq!(instance_used(&db, &healthy).await, 20);
        assert_eq!(
            user_used(&db, &user_id).await,
            20,
            "B 的 20 不能被 A 的二次扣减吞掉"
        );
    }
}
