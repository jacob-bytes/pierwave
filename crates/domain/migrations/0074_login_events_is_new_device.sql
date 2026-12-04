-- 迁移 0074：登录历史增加「新设备」标记。
--
-- 前端早已按 `is_new_device` 渲染徽章，但后端一直没有返回该字段。本次只给
-- `login_events` 追加一列，并在登录成功写历史时判定：
--
--   * 该用户此前是否出现过**归一化后**相同的 `user_agent`（大小写、首尾空白、
--     连续空白都折叠）；第一次出现记为 1，之后为 0；
--   * 空 UA / 全空白 UA 不参与判定，一律为 0——否则所有没有 UA 的登录都会
--     被标成「新设备」；
--   * 判定范围是该用户在 `login_events` 里仍然保留的历史（每用户最近 200 条，
--     见 0071）。更早的记录被裁掉后，同一 UA 可能再次被判为「新设备」，与
--     `is_new_ip` 由 `login_ips` 永久去重的口径不同。
--
-- 历史数据回填：按 `(user_id, 归一化 user_agent)` 分组，组内按
-- `(created_at, rowid)` 升序的第一行置 1，其余保持 0；空 UA 不置。归一化只
-- 处理 ASCII 空白（空格 / 制表 / 换行），与写入路径的
-- `user_agent::comparison_key` 保持一致。回填用相关 NOT EXISTS，不依赖窗口
-- 函数，旧 SQLite 也能执行。
--
-- 迁移只追加：不改 0001–0073，旧数据升级后原样可读。
--
-- English: migration 0074 adds the `is_new_device` flag to `login_events`.
-- The frontend already renders a badge from this field, but the backend never
-- returned it. On every successful sign-in the flag is 1 when the user has not
-- previously signed in with the same normalized user agent (ASCII case folded,
-- leading/trailing and repeated whitespace collapsed); an empty/blank UA never
-- counts as a new device, otherwise every UA-less sign-in would be flagged.
-- The check only sees the retained history (latest 200 rows per user, see 0071),
-- so a UA whose earlier rows were pruned can be flagged again; this differs
-- from `is_new_ip`, which is deduplicated forever by `login_ips`.
--
-- The backfill marks the first row per `(user_id, normalized user_agent)` ordered
-- by `(created_at, rowid)`; blank UAs stay 0. It uses a correlated NOT EXISTS
-- instead of window functions so older SQLite builds work. Only a column is
-- appended; migrations 0001–0073 are unchanged and existing data stays readable.
ALTER TABLE login_events ADD COLUMN is_new_device INTEGER NOT NULL DEFAULT 0;

-- 归一化表达式：先把制表 / 换行折成空格，再折叠连续空格，最后去首尾并转小写。
-- 多轮 replace 覆盖常见的连续空白；UA 里出现 16 个以上连续空格没有意义。
WITH normalized AS (
    SELECT rowid AS row_id,
           user_id,
           created_at,
           lower(
               trim(
                   replace(
                       replace(
                           replace(
                               replace(
                                   replace(
                                       replace(
                                           replace(user_agent, char(9), ' '),
                                           char(10),
                                           ' '
                                       ),
                                       char(13),
                                       ' '
                                   ),
                                   '  ',
                                   ' '
                               ),
                               '  ',
                               ' '
                           ),
                           '  ',
                           ' '
                       ),
                       '  ',
                       ' '
                   )
               )
           ) AS ua_key
    FROM login_events
)
UPDATE login_events
SET is_new_device = 1
WHERE rowid IN (
    SELECT candidate.row_id
    FROM normalized AS candidate
    WHERE candidate.ua_key <> ''
      AND NOT EXISTS (
          SELECT 1
          FROM normalized AS earlier
          WHERE earlier.user_id = candidate.user_id
            AND earlier.ua_key = candidate.ua_key
            AND (
                earlier.created_at < candidate.created_at
                OR (
                    earlier.created_at = candidate.created_at
                    AND earlier.row_id < candidate.row_id
                )
            )
      )
);
