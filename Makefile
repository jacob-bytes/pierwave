# 本机沙箱限制：cargo/npm 的全局缓存在工作区外不可写，统一指到仓库内。
export CARGO_HOME := $(CURDIR)/.cargo-home
export NPM_CONFIG_CACHE := $(CURDIR)/.npm-cache

# 浏览器验收用：优先 CHROME_PATH，其次 macOS 默认 Chrome，再探测 Linux 命令。
CHROME_MACOS ?= /Applications/Google Chrome.app/Contents/MacOS/Google Chrome

.PHONY: check fmt fmt-check clippy test build run web-install web-build web-embed-check web-test web-acceptance web-dev dev e2e verify-xray verify-runtime test-install clean size

check: fmt-check clippy test web-build web-test web-acceptance  ## 提交前跑这个（只校验格式，不改文件）

fmt:
	cargo fmt --all

fmt-check:
	cargo fmt --all -- --check

clippy:
	cargo clippy --workspace --all-targets --quiet -- -D warnings

test:
	# 默认限制测试并行度，避免端口/计时敏感用例在高并发下互相干扰；可显式覆盖。
	RUST_TEST_THREADS=$${RUST_TEST_THREADS:-4} cargo test --workspace --quiet

build:
	cargo build --workspace

run:
	cargo run -p pierwave-master

web-install:
	cd web && npm install --no-audit --no-fund

web-build:
	cd web && npm run build
	node scripts/precompress-web.mjs web/dist

web-embed-check: web-build  ## 构建前端并验证 embed-web 编译/测试（含真实 web/dist 集成）
	cargo test -p pierwave-master --features embed-web

web-test:  ## 前端纯逻辑单测（node:test）
	cd web && npm test

web-acceptance: web-build  ## 浏览器验收（临时目录输出；无 Chrome 时打印 SKIP 并跳过）
	@set -eu; \
	tmp="$${TMPDIR:-/tmp}"; tmp="$${tmp%/}"; \
	out=$$(mktemp -d "$$tmp/pierwave-web-acceptance.XXXXXX"); \
	chrome="$(CHROME_PATH)"; \
	if [ -n "$$chrome" ] && [ ! -x "$$chrome" ]; then \
	  echo "web-acceptance: CHROME_PATH=$$chrome 不可执行，改为自动探测" >&2; \
	  chrome=""; \
	fi; \
	if [ -z "$$chrome" ] && [ -x "$(CHROME_MACOS)" ]; then \
	  chrome="$(CHROME_MACOS)"; \
	fi; \
	if [ -z "$$chrome" ]; then \
	  for name in google-chrome google-chrome-stable chromium chromium-browser; do \
	    found=$$(command -v "$$name" 2>/dev/null || true); \
	    if [ -n "$$found" ]; then chrome="$$found"; break; fi; \
	  done; \
	fi; \
	if [ -z "$$chrome" ]; then \
	  echo "SKIP web-acceptance: 未找到 Chrome（设置 CHROME_PATH 或安装 Google Chrome / chromium）；CI 无浏览器时跳过。"; \
	  rm -rf "$$out"; \
	  exit 0; \
	fi; \
	echo "web-acceptance: CHROME_PATH=$$chrome"; \
	echo "web-acceptance: OUT_DIR=$$out"; \
	for script in shots-public-rates shots-public-status-metrics; do \
	  log="$$out/$${script#shots-}.log"; \
	  ok=0; \
	  for attempt in 1 2; do \
	    if OUT_DIR="$$out" CHROME_PATH="$$chrome" node "web/scripts/$$script.mjs" >"$$log" 2>&1; then \
	      ok=1; break; \
	    fi; \
	    if [ "$$attempt" = 1 ]; then \
	      echo "web-acceptance: $$script 失败，重试一次（浏览器启动抖动）"; \
	      sleep 2; \
	    fi; \
	  done; \
	  if [ "$$ok" != 1 ]; then \
	    tail -40 "$$log"; \
	    echo "FAIL web-acceptance: $$script.mjs 失败，产物保留在 $$out"; \
	    exit 1; \
	  fi; \
	done; \
	for log in public-rates public-status-metrics; do \
	  grep -E '^(checks|screenshots):' "$$out/$$log.log" | sed "s/^/  [$${log#public-}] /" || true; \
	done; \
	rm -rf "$$out"; \
	echo "web-acceptance: OK（临时截图 / report 已清理）"

test-install:  ## install.sh 自测（临时前缀 + stub systemctl，不碰真机）
	./scripts/test-install.sh

e2e:  ## 端到端冒烟：master + agent + 期望态下发 + 公开 1 秒实时帧
	./scripts/e2e.sh
	./scripts/e2e-realtime.sh

verify-runtime:  ## 系统层验证（转发监听 / tc 限速 / 还原），需要 root
	./scripts/verify-runtime.sh $(ARGS)

verify-xray:  ## 真机验证：用真实 Xray 起节点并实际连一次（退出时清理干净）
	cargo build --release -p pierwave-master
	./scripts/verify-xray.sh

web-dev:
	cd web && npm run dev

dev:  ## 后端 + 前端并行（两个终端更稳）
	cargo run -p pierwave-master

clean:  ## 删除构建产物（target/ 与 web/dist），不动 .cargo-home / .npm-cache / node_modules
	cargo clean
	rm -rf web/dist
	@echo "已清理 target/ 与 web/dist；重新构建会再生成。"

size:  ## 查看各部分占用的磁盘空间，便于发现构建产物膨胀
	@du -sh target .cargo-home .npm-cache web/node_modules web/dist 2>/dev/null | sort -hr
	@df -h . | tail -1
