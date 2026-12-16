# 节点问题标记布局 / Node problem badge layout

最新走查里，节点行的问题标记（「不支持该组合，已跳过」/「TLS 缺少证书，已跳过」）和名称挤在同一行，1440 下名称只剩 85px、1024 下只剩 3px。现在问题标记换到名称下方的独立可换行区域（`[data-slot="node-issue-row"]`），名称使用 `flex-1` 占满剩余宽度。

## 结果 / Results

- 1440：每个名称可用宽度 **221px**（修复前 85px）；
- 1024：每个名称可用宽度 **134px**（修复前 3px），旧节点名称仍完整可读；
- 390：窄屏卡片正常显示 3 张，旧节点卡片带问题标记，无页面横向溢出；
- 亮色 / 暗色两套主题都跑过；脚本断言页面无 console / pageerror。

旧的 `node.combo_unsupported` / `node.cert_required` 节点无法通过 API 校验写入，脚本先用 API 建正常节点，再用 `sqlite3` 把它们改成历史存量数据，因此列表 / `problems` 走的是真实后端。

> In the latest walkthrough the node problem badges ("Unsupported combination, skipped" / "TLS certificate missing, skipped") shared the name row and squeezed the name down to 85px at 1440 and 3px at 1024. The badges now live on their own wrapping row below the name (`[data-slot="node-issue-row"]`), and the name takes the remaining width with `flex-1`.
>
> - 1440: **221px** available per name (was 85px);
> - 1024: **134px** available per name (was 3px), legacy node names remain fully readable;
> - 390: three mobile cards render correctly, legacy cards carry the problem badges, and the page has no horizontal overflow;
> - both light and dark themes were exercised; the script asserts no console errors or page errors.
>
> Legacy `node.combo_unsupported` / `node.cert_required` rows cannot be written through the validating API, so the script creates normal nodes through the API and then updates them to historical data via `sqlite3`; the list and `problems` come from the real backend.

## 运行 / Run

```sh
make web-build
PIERWAVE_ADDR=127.0.0.1:8798 \
PIERWAVE_DB='sqlite:///tmp/pierwave-node-review-shots/db.sqlite?mode=rwc' \
PIERWAVE_ADMIN_PASSWORD=devpass123 \
./target/debug/pierwave-master

BASE=http://127.0.0.1:8798 \
PIERWAVE_ADMIN_PASSWORD=devpass123 \
PIERWAVE_SHOT_DB=/tmp/pierwave-node-review-shots/db.sqlite \
node web/screenshots/node-problem-layout/shots.mjs
```

截图 / Screenshots: `node-problem-{1440,1024,390}-{dark,light}.png`；测量数据在 `report.json`。
