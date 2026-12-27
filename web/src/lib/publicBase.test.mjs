import assert from "node:assert/strict";
import test from "node:test";
import {
  EXAMPLE_PLACEHOLDER_BASE,
  MAX_PUBLIC_BASE_URL_CHARS,
  agentInstallCommandAvailable,
  agentInstallPreview,
  curlProtoFlags,
  exampleUrls,
  isPlaintextLoopback,
  isPlaintextNonLoopback,
  isRunnableInstallCommand,
  isValidPublicBaseUrl,
  normalizePublicBaseUrl,
  resolvePublicBase,
  subscriptionPreview,
} from "./publicBase.ts";

const installCommand = (base, flags = "--proto '=https' --tlsv1.2") =>
  `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl ${flags} -fsSL "${base}/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")`;

test("plaintext loopback and non-loopback bases mirror the backend install-script gate", () => {
  for (const base of [
    "http://panel.example.com",
    "http://10.0.0.5:8787",
    "http://1.2.3.4",
    "http://[2001:db8::1]:8787",
  ]) {
    assert.equal(isPlaintextLoopback(base), false, base);
    assert.equal(isPlaintextNonLoopback(base), true, base);
    assert.equal(agentInstallCommandAvailable(base), false, base);
  }
  for (const base of [
    "https://panel.example.com",
    "https://10.0.0.5:8787",
    "http://localhost:8787",
    "http://127.0.0.1:8787",
    "http://[::1]:8787",
  ]) {
    assert.equal(isPlaintextNonLoopback(base), false, base);
    assert.equal(agentInstallCommandAvailable(base), true, base);
  }
  for (const base of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
    assert.equal(isPlaintextLoopback(base), true, base);
    assert.equal(curlProtoFlags(base), "--proto '=http'", base);
  }
  for (const base of ["https://panel.example.com", "https://127.0.0.1:8787"]) {
    assert.equal(isPlaintextLoopback(base), false, base);
    assert.equal(curlProtoFlags(base), "--proto '=https' --tlsv1.2", base);
  }
  // 误配的明文公网地址也生成只允许 HTTPS 的命令（与后端 curl_proto_flags 一致）。
  assert.equal(curlProtoFlags("http://panel.example.com"), "--proto '=https' --tlsv1.2");
  // 空值 / 非法值不能拼出安装命令。
  assert.equal(agentInstallCommandAvailable(""), false);
  assert.equal(agentInstallCommandAvailable("not-a-url"), false);
});

test("backend HTTP notices are not treated as runnable commands", () => {
  assert.equal(
    isRunnableInstallCommand(
      "curl --proto '=https' --tlsv1.2 -fsSL https://panel.example.com/api/agent/install.sh?token=t | sudo bash",
    ),
    true,
  );
  assert.equal(
    isRunnableInstallCommand(
      "curl --proto '=http' -fsSL http://127.0.0.1:8787/api/agent/install.sh?token=t | sudo bash",
    ),
    true,
  );
  assert.equal(
    isRunnableInstallCommand(
      `(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "https://panel.example.com/api/agent/install.sh?token=t" -o "$TMP" && sudo bash "$TMP")`,
    ),
    true,
  );
  assert.equal(
    isRunnableInstallCommand(
      "无法生成安装命令：当前对外地址 http://panel.example.com 不是 HTTPS（回环地址除外）。 / Install command unavailable: …",
    ),
    false,
  );
  assert.equal(isRunnableInstallCommand(""), false);
});

test("empty value means no override", () => {
  assert.equal(normalizePublicBaseUrl(""), "");
  assert.equal(normalizePublicBaseUrl("   "), "");
  assert.equal(isValidPublicBaseUrl("   "), true);
});

test("accepts http(s)://host[:port] and trims whitespace", () => {
  assert.equal(
    normalizePublicBaseUrl("  https://panel.example.com  "),
    "https://panel.example.com",
  );
  assert.equal(
    normalizePublicBaseUrl("HTTP://10.0.0.5:8787"),
    "http://10.0.0.5:8787",
  );
  assert.equal(
    normalizePublicBaseUrl("HTTPS://Panel.Example.COM:443"),
    "https://Panel.Example.COM:443",
  );
  assert.equal(normalizePublicBaseUrl("http://[::1]:8787"), "http://[::1]:8787");
  assert.equal(normalizePublicBaseUrl("http://localhost"), "http://localhost");
});

test("rejects paths, non-http schemes, missing hosts and bad ports", () => {
  for (const raw of [
    "panel.example.com",
    "ftp://panel.example.com",
    "//panel.example.com",
    "https://panel.example.com/",
    "https://panel.example.com/path",
    "https://panel.example.com?x=1",
    "https://panel.example.com#top",
    "http://",
    "http://:8787",
    "http://-",
    "http://[::1",
    "http://[not-ipv6]",
    "http://[....]",
    "http://panel.example.com:",
    "http://panel.example.com:abc",
    "http://panel.example.com:0",
    "http://panel.example.com:65536",
    "https://user:pass@panel.example.com",
    "https://panel.example.com /x",
    "x".repeat(MAX_PUBLIC_BASE_URL_CHARS + 1),
  ]) {
    assert.equal(isValidPublicBaseUrl(raw), false, raw);
  }
});

test("only subscription configured: agent still uses the access address", () => {
  assert.equal(
    resolvePublicBase("", "https://sub.example.com", "agent", "http://fallback"),
    "http://fallback",
  );
  assert.equal(
    resolvePublicBase(
      "",
      "https://sub.example.com",
      "subscription",
      "http://fallback",
    ),
    "https://sub.example.com",
  );
});

test("only agent configured: subscription falls back to it", () => {
  assert.equal(
    resolvePublicBase(
      "https://panel.example.com",
      "",
      "subscription",
      "http://fallback",
    ),
    "https://panel.example.com",
  );
  assert.equal(
    resolvePublicBase(
      "https://panel.example.com",
      "",
      "agent",
      "http://fallback",
    ),
    "https://panel.example.com",
  );
});

test("both configured: subscription wins for subscription links", () => {
  assert.equal(
    resolvePublicBase(
      "https://panel.example.com",
      "https://sub.example.com",
      "agent",
      "http://fallback",
    ),
    "https://panel.example.com",
  );
  assert.equal(
    resolvePublicBase(
      "https://panel.example.com",
      "https://sub.example.com",
      "subscription",
      "http://fallback",
    ),
    "https://sub.example.com",
  );
});

test("both empty: access address is used and trailing slash is removed", () => {
  assert.equal(
    resolvePublicBase("", "", "agent", "http://panel.example.com/"),
    "http://panel.example.com",
  );
  assert.equal(
    resolvePublicBase("", "", "subscription", "http://panel.example.com/"),
    "http://panel.example.com",
  );
});

test("previews always join exactly one slash", () => {
  assert.equal(
    agentInstallPreview("https://panel.example.com/"),
    installCommand("https://panel.example.com"),
  );
  assert.equal(
    subscriptionPreview("https://sub.example.com/"),
    "https://sub.example.com/api/v1/sub/abc123",
  );
});

test("install preview is a complete runnable command, never a bare URL", () => {
  const https = agentInstallPreview("https://panel.example.com");
  // 与后端同构：0600 临时文件 + trap 清理 + curl 失败不执行 + sudo bash。
  assert.match(https, /^\(umask 077; TMP=\$\(mktemp\) \|\| exit 1; trap 'rm -f "\$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1\.2 -fsSL "https:\/\/panel\.example\.com\/api\/agent\/install\.sh\?token=<token>" -o "\$TMP" && sudo bash "\$TMP"\)$/);
  assert.equal(isRunnableInstallCommand(https), true, "预览必须被识别为可执行命令");
  assert.ok(!/^https?:\/\//.test(https), "不能再是裸 URL");

  // 回环 http 用 `--proto '=http'`，不强制 TLS；仍保留 sudo bash 与临时文件。
  const loopback = agentInstallPreview("http://127.0.0.1:8787");
  assert.equal(loopback, installCommand("http://127.0.0.1:8787", "--proto '=http'"));
  assert.equal(isRunnableInstallCommand(loopback), true);
  assert.doesNotMatch(loopback, /--tlsv1\.2/);
});

const PLACEHOLDER_INSTALL = installCommand(EXAMPLE_PLACEHOLDER_BASE);
const PLACEHOLDER_SUB = `${EXAMPLE_PLACEHOLDER_BASE}/api/v1/sub/abc123`;

test("exampleUrls falls back to a placeholder domain when both are empty", () => {
  const empty = exampleUrls("", "");
  assert.deepEqual(empty, {
    installCommand: PLACEHOLDER_INSTALL,
    subscriptionLink: PLACEHOLDER_SUB,
  });
  // 空串、纯空白、null/undefined 都算未填写。
  for (const [agent, subscription] of [
    ["   ", "  "],
    [null, undefined],
  ]) {
    assert.deepEqual(exampleUrls(agent, subscription), empty);
  }
  // 不能回退到当前访问地址这类本地地址。
  assert.ok(!empty.installCommand.includes("127.0.0.1"));
  assert.ok(!empty.subscriptionLink.includes("localhost"));
});

test("exampleUrls follows a filled Agent address for both examples", () => {
  assert.deepEqual(exampleUrls("https://panel.example.com", ""), {
    installCommand: installCommand("https://panel.example.com"),
    subscriptionLink: "https://panel.example.com/api/v1/sub/abc123",
  });
});

test("exampleUrls uses the placeholder install command when only subscription is set", () => {
  assert.deepEqual(exampleUrls("", "https://sub.example.com"), {
    installCommand: PLACEHOLDER_INSTALL,
    subscriptionLink: "https://sub.example.com/api/v1/sub/abc123",
  });
});

test("exampleUrls uses the subscription address when both are filled", () => {
  assert.deepEqual(
    exampleUrls("https://panel.example.com", "https://sub.example.com"),
    {
      installCommand: installCommand("https://panel.example.com"),
      subscriptionLink: "https://sub.example.com/api/v1/sub/abc123",
    },
  );
});

test("exampleUrls never joins an invalid address", () => {
  // 两个都非法：全部回退占位域名，不出现半截 URL。
  assert.deepEqual(exampleUrls("https://bad/path", "not-a-url"), {
    installCommand: PLACEHOLDER_INSTALL,
    subscriptionLink: PLACEHOLDER_SUB,
  });
  // Agent 非法但订阅合法：安装命令用占位，订阅链接仍跟随合法输入。
  assert.deepEqual(exampleUrls("https://bad/path", "https://sub.example.com"), {
    installCommand: PLACEHOLDER_INSTALL,
    subscriptionLink: "https://sub.example.com/api/v1/sub/abc123",
  });
  // 订阅非法：不回退到合法 Agent 地址，也不拼半截地址。
  assert.deepEqual(exampleUrls("https://panel.example.com", "https://bad/path"), {
    installCommand: installCommand("https://panel.example.com"),
    subscriptionLink: PLACEHOLDER_SUB,
  });
});

test("exampleUrls normalizes trailing slashes and surrounding whitespace", () => {
  assert.deepEqual(
    exampleUrls("  https://panel.example.com/  ", "https://sub.example.com//"),
    {
      installCommand: installCommand("https://panel.example.com"),
      subscriptionLink: "https://sub.example.com/api/v1/sub/abc123",
    },
  );
  // 只有 scheme 的输入去掉尾斜杠后仍非法，不能拼出 `https:api/...`。
  assert.deepEqual(exampleUrls("https:///", "https://"), {
    installCommand: PLACEHOLDER_INSTALL,
    subscriptionLink: PLACEHOLDER_SUB,
  });
});
