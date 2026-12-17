#!/usr/bin/env bash
# 公开实时速率端到端：真 master + 真 agent 的 1 秒 NetSample 帧 → 公开 WS。
#
# 链路：Agent 每秒发 AgentMessage::NetSample → 主控内存差分 → 每秒广播
# PublicRateEvent → GET /api/v1/public/ws → 浏览器/脚本每秒收到 rates 帧。
#
# 为什么替换「网卡累计计数」的来源（/proc/net/dev）：
#   * 本机 macOS 没有 /proc/net/dev，Agent 的 collect_net_counters() 按设计
#     返回 None，一帧都不发——直接跑真 Agent 永远是空的；
#   * 即使在 Linux，本 e2e 的 master/agent 全部走 127.0.0.1，而 Agent 明确
#     排除 lo 网卡，计数器不会随 e2e 流量变化，也就无法稳定产生「变化帧」。
# 因此这里把 Agent 二进制里**等长**的路径常量换成 fixture 文件路径，再由本
# 脚本每 250ms 原子递增计数。Agent 的 1 秒调度、线协议、主控聚合、公开 WS
# 全部是真实代码路径，只有「操作系统计数器」这一项是测试替身。不改 Rust 源码；
# 二进制里找不到该常量（或替换路径不等长）会立刻报错，不静默降级。
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
PORT=${PORT:-8792}
WORK=${WORK:-/tmp/pierwave-e2e-realtime}
BASE="http://127.0.0.1:$PORT"

# 启动时明确本次用什么校验生成的 Xray 配置：真实 Xray（指定/PATH）或严格结构校验。
"$ROOT/scripts/e2e-xray-check.sh" --describe

# Agent 里 /proc/net/dev 是 13 字节的 &'static str；替换路径必须等长。
FIXTURE_DIR=/tmp/pwnd
FIXTURE_DEV=$FIXTURE_DIR/dev
PATCHED_AGENT=$WORK/pierwave-agent-net-fixture
if [ "${#FIXTURE_DEV}" -ne 13 ]; then
  echo "FAIL: fixture 路径必须是 13 字节（与 /proc/net/dev 等长），实际 ${#FIXTURE_DEV}：$FIXTURE_DEV" >&2
  exit 1
fi

MASTER_PID=""
AGENT_PID=""
FIXTURE_PID=""
LOCK=${WORK}.lock
LOCK_OWNED=""
cleanup() {
  for pid in "${AGENT_PID}" "${FIXTURE_PID}" "${MASTER_PID}"; do
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  # 只清理自己创建的东西：并发启动时，失败的一方不能删掉正在运行那方的
  # fixture / 锁，否则会把对方「莫名其妙」弄失败。
  if [ -n "${LOCK_OWNED}" ]; then
    # 不留下一个被改过字符串、可被误执行的 Agent 副本。
    rm -rf "$FIXTURE_DIR"
    rm -rf "${LOCK}"
  fi
}
trap cleanup EXIT

# 同一份 WORK + 端口只能跑一个实例：并发跑会互删数据库、抢监听端口，
# 表现成「公开 WS 一直收不到帧」这种极难定位的超时。宁可显式失败。
mkdir -p "$(dirname "$LOCK")"
if ! mkdir "$LOCK" 2>/dev/null; then
  OTHER_PID=$(cat "$LOCK/pid" 2>/dev/null || true)
  if [ -n "$OTHER_PID" ] && kill -0 "$OTHER_PID" 2>/dev/null; then
    echo "FAIL: 另一个 e2e-realtime 正在运行（pid ${OTHER_PID}，锁 ${LOCK}）" >&2
    exit 1
  fi
  # 上一次被 SIGKILL 掉留下的陈旧锁：PID 已不在，直接回收。
  rm -rf "$LOCK"
  mkdir "$LOCK" || { echo "FAIL: 无法创建锁 ${LOCK}" >&2; exit 1; }
fi
echo $$ > "$LOCK/pid"
LOCK_OWNED=1

rm -rf "$WORK"
mkdir -p "$WORK"
CARGO_HOME=$ROOT/.cargo-home cargo build -q -p pierwave-master -p pierwave-agent

dump_logs() {
  echo "--- master.log（末 30 行）---"
  tail -n 30 "$WORK/master.log" 2>/dev/null || echo "(master.log 不存在)"
  echo "--- agent.log（末 30 行）---"
  tail -n 30 "$WORK/agent.log" 2>/dev/null || echo "(agent.log 不存在)"
}
fail() {
  echo "FAIL: $*"
  dump_logs
  exit 1
}
# `set -e` 直接退出的路径（没有走 fail）也要带日志片段，否则 CI 只剩一行退出码。
on_error() {
  local status=$?
  echo "FAIL: 第 ${BASH_LINENO[0]} 行命令失败（exit=${status}）"
  dump_logs
}
trap on_error ERR

jget() { python3 -c 'import sys,json;print(json.load(sys.stdin)'"$1"')'; }

# ---------------------------------------------------------------- 前置检查
command -v node >/dev/null 2>&1 || fail "需要 Node.js（脚本用 Node 内置的全局 WebSocket，不装任何 npm 包）"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 22 ] \
  || fail "需要 Node >= 22（全局 WebSocket）；当前 $(node --version)。CI 请显式安装 Node 24"
node -e 'if (typeof WebSocket !== "function") process.exit(1)' \
  || fail "Node 没有全局 WebSocket（需要 Node >= 22）"

# ---------------------------------------------------------------- 主控
PIERWAVE_ADDR="127.0.0.1:$PORT" PIERWAVE_DB="sqlite://$WORK/db.sqlite?mode=rwc" \
PIERWAVE_ADMIN_PASSWORD=devpass1 ./target/debug/pierwave-master > "$WORK/master.log" 2>&1 &
MASTER_PID=$!

for _ in $(seq 1 100); do
  curl -sf "$BASE/api/v1/health" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -sf "$BASE/api/v1/health" >/dev/null || fail "master 未启动"
# 端口上可能有上一次运行残留的 master：健康检查会误判成「本次已启动」，
# 而新进程其实因端口占用已经退出。必须确认自己拉起的 PID 还活着。
kill -0 "$MASTER_PID" 2>/dev/null || fail "本次启动的 master 进程已退出（端口 $PORT 被占用？）"

curl -sf -c "$WORK/cookie" -X POST "$BASE/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d '{"username":"admin","password":"devpass1"}' >/dev/null \
  || fail "登录失败"
echo "ok 主控已启动并登录（${BASE}）"

TOKEN=$(curl -sf -b "$WORK/cookie" -X POST "$BASE/api/v1/servers" -H 'Content-Type: application/json' \
  -d '{"name":"realtime-1","address":"10.9.9.9"}' | jget '["token"]')
[ -n "$TOKEN" ] && [ "$TOKEN" != "None" ] || fail "建服务器没有返回 token"
SERVER_ID=$(curl -sf -b "$WORK/cookie" "$BASE/api/v1/servers" | jget '["items"][0]["id"]')
[ -n "$SERVER_ID" ] && [ "$SERVER_ID" != "None" ] || fail "列表里找不到刚建的服务器"
echo "ok 建服务器 id=$SERVER_ID"

# ---------------------------------------------------------------- 真 Agent（计数器源换 fixture）
cat > "$WORK/fake-stats.sh" <<'SH'
#!/bin/sh
echo '{"stat":[]}'
SH
chmod 755 "$WORK/fake-stats.sh"

cat > "$WORK/agent.toml" <<TOML
mode = "remote"
master_url = "$BASE"
token = "$TOKEN"
connection_mode = "websocket"
xray_mode = "external"
xray_config_path = "$WORK/xray/config.json"
restart_command = "true"
xray_test_command = "$ROOT/scripts/e2e-xray-check.sh"
stats_query_command = "$WORK/fake-stats.sh"
stats_interval_secs = 1
state_dir = "$WORK/state"
upgrade_state_dir = "$WORK/state"
tc_state_path = "$WORK/tc-state.json"
TOML

mkdir -p "$FIXTURE_DIR"
cp target/debug/pierwave-agent "$PATCHED_AGENT"
python3 - "$PATCHED_AGENT" "$FIXTURE_DEV" <<'PY'
import sys

path, replacement = sys.argv[1], sys.argv[2]
needle = b"/proc/net/dev"
if len(replacement.encode()) != len(needle):
    raise SystemExit(f"FAIL: 替换路径长度 {len(replacement.encode())} != {len(needle)}")
blob = open(path, "rb").read()
count = blob.count(needle)
if count == 0:
    raise SystemExit(
        "FAIL: Agent 二进制里找不到 /proc/net/dev，无法把计数器源指向 fixture；"
        "如果 Agent 改了实现，请同步更新本脚本"
    )
open(path, "wb").write(blob.replace(needle, replacement.encode()))
print(f"ok Agent 计数器源已指向 fixture：{replacement}（替换 {count} 处等长常量）")
PY
chmod +x "$PATCHED_AGENT"
if [ "$(uname -s)" = "Darwin" ]; then
  # 改字节会让 ad-hoc 签名失效，Apple Silicon 上内核对坏签名直接 SIGKILL。
  codesign --force --sign - "$PATCHED_AGENT" >/dev/null 2>&1 \
    || fail "codesign 失败：无法给改过常量的 Agent 副本重新签名"
fi

# 每 250ms 原子刷新一次累计计数：-lo 跳过，eth0 的行是 Agent 唯一读取来源。
# 计数按 wall clock 单调递增，任意相邻两次采样都能算出可信的 1 秒速率。
fixture_loop() {
  while :; do
    local ms rx tx
    ms=$(python3 -c 'import time;print(int(time.time()*1000))')
    rx=$(( ms * 1000 + (ms % 977) * 7 ))
    tx=$(( ms * 500 + (ms % 641) * 3 ))
    printf 'Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 1 0 0 0 0 0 0 0 1 0 0 0 0 0 0 0\n  eth0: %s 0 0 0 0 0 0 0 %s 0 0 0 0 0 0 0\n' \
      "$rx" "$tx" > "$FIXTURE_DEV.tmp"
    mv -f "$FIXTURE_DEV.tmp" "$FIXTURE_DEV"
    sleep 0.25
  done
}
fixture_loop &
FIXTURE_PID=$!
for _ in $(seq 1 40); do [ -s "$FIXTURE_DEV" ] && break; sleep 0.05; done
[ -s "$FIXTURE_DEV" ] || fail "fixture 计数器没有写出来：$FIXTURE_DEV"
echo "ok fixture 计数器就绪：$FIXTURE_DEV"

"$PATCHED_AGENT" -c "$WORK/agent.toml" > "$WORK/agent.log" 2>&1 &
AGENT_PID=$!

ONLINE=""
for _ in $(seq 1 100); do
  ONLINE=$(curl -sf -b "$WORK/cookie" "$BASE/api/v1/servers" 2>/dev/null | jget '["items"][0]["status"]' 2>/dev/null || echo "")
  [ "$ONLINE" = "online" ] && break
  sleep 0.2
done
[ "$ONLINE" = "online" ] || fail "Agent 没有上线（status=${ONLINE}）"
echo "ok Agent 已连接并上线"

# ---------------------------------------------------------------- 公开可见
# 字段名以 PATCH /api/v1/servers/{id} 的回显为准（PatchServer.public_visible）。
VISIBLE=$(curl -sf -b "$WORK/cookie" -X PATCH "$BASE/api/v1/servers/$SERVER_ID" \
  -H 'Content-Type: application/json' -d '{"public_visible":true}' \
  | jget '["server"]["public_visible"]')
[ "$VISIBLE" = "True" ] || fail "PATCH public_visible=true 未生效（回显 ${VISIBLE}）"
echo "ok PATCH /servers/$SERVER_ID public_visible=true（回显 true）"
# 让 1 秒聚合先跑到至少一帧速率，公开 WS 的首帧快照才有内容可断言。
sleep 1

# ---------------------------------------------------------------- 公开 WS
SESSION_COOKIE="pierwave_session=$(awk '$6 == "pierwave_session" {print $7}' "$WORK/cookie")"
[ "$SESSION_COOKIE" != "pierwave_session=" ] || fail " Cookie jar 里找不到 pierwave_session"

cat > "$WORK/public_ws.mjs" <<'JS'
// 真实公开 WebSocket 客户端：只用 Node 内置全局 WebSocket / fetch，不装任何包。
const base = process.argv[2];
const serverId = process.argv[3];
const cookie = process.env.PIERWAVE_SESSION_COOKIE || "";
const wsUrl = base.replace(/^http/, "ws") + "/api/v1/public/ws";
const started = Date.now();
const elapsed = () => (Date.now() - started) / 1000;

const hardStop = setTimeout(() => {
  console.error(`FAIL: 公开 WS 断言总超时（${elapsed().toFixed(1)}s）`);
  process.exit(1);
}, 30_000);

const queue = [];
const waiters = [];
let closed = false;
let closeInfo = "";
// 成功收尾时 ws.close() 可能再触发一次 error/close；成功后不再当作失败。
let finished = false;

function nextFrame(timeoutMs, label) {
  if (queue.length) return Promise.resolve(queue.shift());
  if (closed) return Promise.reject(new Error(`${label}：WebSocket 已关闭 ${closeInfo}`));
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`${label}：${timeoutMs}ms 内没有新帧`));
      }, timeoutMs),
    };
    waiters.push(waiter);
  });
}

const ws = new WebSocket(wsUrl);
ws.addEventListener("open", () => {
  console.log(`ok 公开 WS 已连接：${wsUrl}（+${elapsed().toFixed(2)}s）`);
});
ws.addEventListener("message", (event) => {
  let message;
  try {
    message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
  } catch {
    return;
  }
  const frame = { at: Date.now(), message };
  const waiter = waiters.shift();
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.resolve(frame);
  } else {
    queue.push(frame);
  }
});
ws.addEventListener("error", () => {
  if (finished) return;
  console.error("FAIL: 公开 WS 连接出错（握手被拒 / 连接断开）");
  process.exit(1);
});
ws.addEventListener("close", (event) => {
  closed = true;
  closeInfo = `code=${event.code} reason=${event.reason || ""}`;
  while (waiters.length) {
    const waiter = waiters.shift();
    clearTimeout(waiter.timer);
    waiter.reject(new Error(`WebSocket 已关闭 ${closeInfo}`));
  }
});

async function waitForRatesWithId(timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`${label}：${timeoutMs}ms 内没有收到包含 ${serverId} 的 rates 帧`);
    }
    const { at, message } = await nextFrame(remaining, label);
    if (message.type !== "rates") continue;
    const rows = Array.isArray(message.servers) ? message.servers : [];
    const row = rows.find((item) => item.id === serverId);
    if (row) return { at, row, message };
    console.log(
      `${label}：收到 rates 帧但暂不含 ${serverId}（servers=${rows.length}），继续等`,
    );
  }
}

async function waitForRemoved(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`${timeoutMs}ms 内没有收到包含 ${serverId} 的 removed 帧`);
    }
    const { at, message } = await nextFrame(remaining, "removed");
    if (message.type === "removed" && Array.isArray(message.ids) && message.ids.includes(serverId)) {
      return at;
    }
  }
}

async function main() {
  const first = await waitForRatesWithId(5_000, "首帧");
  console.log(
    `ok 首帧：+${((first.at - started) / 1000).toFixed(2)}s，含 id=${serverId}，` +
      `rx_bps=${first.row.rx_bps.toFixed(1)} tx_bps=${first.row.tx_bps.toFixed(1)}（servers=${first.message.servers.length}）`,
  );

  // 首帧可能是「连接瞬间的快照」，主控的 1s ticker 可能紧接着再发一帧；
  // 所以固定收两个间隔：每个都必须 <=3s（在要求窗口内），且至少有一个约 1s
  // ——这才是「1 秒 cadence」而不是 15 秒心跳（15s 内最多 0 个帧）。
  let previous = first.at;
  const gaps = [];
  while (gaps.length < 2) {
    const next = await waitForRatesWithId(3_000, "更新帧");
    const gap = (next.at - previous) / 1000;
    gaps.push(gap);
    previous = next.at;
    console.log(
      `ok 更新帧：间隔 ${gap.toFixed(2)}s，rx_bps=${next.row.rx_bps.toFixed(1)} ` +
        `tx_bps=${next.row.tx_bps.toFixed(1)}（+${((next.at - started) / 1000).toFixed(2)}s）`,
    );
  }
  if (gaps.some((gap) => gap > 3.0)) {
    throw new Error(`更新间隔超过 3s：${gaps.map((gap) => gap.toFixed(2)).join(", ")}`);
  }
  if (!gaps.some((gap) => gap >= 0.5 && gap <= 1.6)) {
    throw new Error(
      `两个更新间隔里没有一个接近 1s（1 秒 cadence 未生效）：` +
        `${gaps.map((gap) => gap.toFixed(2)).join(", ")}`,
    );
  }

  // 隐藏：增量 rates 帧只是「变化子集」，某帧里没有该 id 不能证明被移除；
  // 只有 removed 是明确的移除信号，所以这里断言 removed（而不是「id 消失」）。
  const response = await fetch(`${base}/api/v1/servers/${encodeURIComponent(serverId)}`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ public_visible: false }),
  });
  const body = await response.json().catch(() => null);
  if (response.status !== 200) {
    throw new Error(`隐藏服务器失败：HTTP ${response.status} ${JSON.stringify(body)}`);
  }
  if (!body || !body.server || body.server.public_visible !== false) {
    throw new Error(`PATCH 回显不是 public_visible=false：${JSON.stringify(body)}`);
  }
  const hiddenAt = Date.now();
  console.log("ok PATCH public_visible=false（HTTP 200，回显 false）");

  const removedAt = await waitForRemoved(5_000);
  console.log(`ok 隐藏后 ${((removedAt - hiddenAt) / 1000).toFixed(2)}s 收到 removed（ids 含 ${serverId}）`);
  console.log(
    `PASS 实时帧读数：首帧 +${((first.at - started) / 1000).toFixed(2)}s，更新间隔 ` +
      `${gaps.map((gap) => gap.toFixed(2) + "s").join(" / ")}，removed +${((removedAt - hiddenAt) / 1000).toFixed(2)}s`,
  );
  finished = true;
  clearTimeout(hardStop);
  ws.close();
  // 让 stdout 的管道写入先冲刷，再退出（process.exit 会丢掉未 flush 的日志）。
  await new Promise((resolve) => setTimeout(resolve, 100));
  process.exit(0);
}

main().catch(async (error) => {
  finished = true; // 收尾阶段的 close/error 不再重复报错
  clearTimeout(hardStop);
  console.error(`FAIL: ${error.message}`);
  try {
    ws.close();
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 100));
  process.exit(1);
});
JS

echo "--- 公开实时 WS：5s 内首帧、3s 内更新、隐藏后 removed ---"
# 选 removed 而不是「id 消失」：增量 rates 帧只是变化子集，某帧里没有该 id
# 不代表服务器被移除（它只是本秒没变化）；removed 才是协议里明确的移除信号。
if ! PIERWAVE_SESSION_COOKIE="$SESSION_COOKIE" node "$WORK/public_ws.mjs" "$BASE" "$SERVER_ID"; then
  fail "公开实时 WS 断言失败（见上；日志：$WORK/master.log, $WORK/agent.log）"
fi

echo "PASS 公开实时速率 e2e 通过（$WORK/master.log, $WORK/agent.log）"
