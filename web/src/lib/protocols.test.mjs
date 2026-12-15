import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedSecurities,
  allowedTransports,
  buildConfigSkeleton,
  generateRealityPrivateKey,
  isCombinationAllowed,
  isValidRealityPrivateKey,
  NODE_PROTOCOLS,
  NODE_SECURITIES,
  NODE_TRANSPORTS,
  PROTOCOL_MATRIX,
  realityPrivateKeyIssue,
} from "./protocols.ts";

const RFC7748_PRIVATE_KEY = "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo";
const RFC7748_PRIVATE_KEY_STANDARD =
  Buffer.from(RFC7748_PRIVATE_KEY, "base64url").toString("base64");

test("REALITY skeleton ships a generated private key instead of an empty one", () => {
  const skeleton = buildConfigSkeleton("vless", "tcp", "reality");
  const stream = skeleton.streamSettings;
  const reality = stream.realitySettings;

  assert.equal(typeof reality.privateKey, "string");
  assert.ok(reality.privateKey.length > 0, "REALITY 私钥不能为空");
  assert.match(reality.privateKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(isValidRealityPrivateKey(reality.privateKey), true);
  assert.equal(Buffer.from(reality.privateKey, "base64url").length, 32);
  // 其它 REALITY 参数字段保持原有默认值。
  assert.deepEqual(reality.serverNames, ["www.example.com"]);
  assert.deepEqual(reality.shortIds, [""]);
});

test("REALITY skeleton key is fresh on every build", () => {
  const first = buildConfigSkeleton("vless", "tcp", "reality").streamSettings
    .realitySettings.privateKey;
  const second = buildConfigSkeleton("vless", "tcp", "reality").streamSettings
    .realitySettings.privateKey;
  assert.notEqual(first, second);
});

test("non-REALITY skeletons do not carry reality settings", () => {
  const tls = buildConfigSkeleton("vless", "tcp", "tls");
  assert.equal(tls.streamSettings.realitySettings, undefined);
  const plain = buildConfigSkeleton("vless", "tcp", "none");
  assert.equal(plain.streamSettings.realitySettings, undefined);
});

test("TLS skeleton has no empty certificate placeholder for Xray 26", () => {
  const skeleton = buildConfigSkeleton("vless", "tcp", "tls");
  const tls = skeleton.streamSettings.tlsSettings;
  assert.equal(tls.certificates, undefined, "空路径证书占位必须去掉");
  assert.equal(tls.serverName, "");
});

test("protocol x transport x security matrix only exposes Xray 26 combinations", () => {
  // 28 = vless 11 + vmess 10 + trojan 6 + shadowsocks 1。
  let count = 0;
  for (const protocol of NODE_PROTOCOLS) {
    for (const transport of NODE_TRANSPORTS) {
      for (const security of NODE_SECURITIES) {
        if (isCombinationAllowed(protocol, transport, security)) count += 1;
      }
    }
  }
  assert.equal(count, 28);

  // 被 Xray 26 移除的传输 / 协议不能再出现在下拉框里。
  for (const transport of ["http", "h2", "quic", "kcp"]) {
    assert.equal(
      NODE_TRANSPORTS.includes(transport),
      false,
      `${transport} 必须从传输列表移除`,
    );
  }
  for (const protocol of ["socks", "http"]) {
    assert.equal(
      NODE_PROTOCOLS.includes(protocol),
      false,
      `${protocol} 必须从协议列表移除`,
    );
  }

  // Shadowsocks 只允许 tcp + none；trojan 不允许 REALITY。
  assert.equal(isCombinationAllowed("shadowsocks", "tcp", "none"), true);
  for (const transport of NODE_TRANSPORTS.filter((item) => item !== "tcp")) {
    assert.equal(isCombinationAllowed("shadowsocks", transport, "none"), false);
  }
  for (const transport of NODE_TRANSPORTS) {
    assert.equal(isCombinationAllowed("trojan", transport, "reality"), false);
  }
  assert.equal(isCombinationAllowed("vless", "tcp", "reality"), true);
  assert.equal(isCombinationAllowed("vless", "ws", "reality"), false);
});

test("every exposed combination has a settings skeleton entry", () => {
  for (const protocol of NODE_PROTOCOLS) {
    for (const transport of allowedTransports(protocol)) {
      const security = allowedSecurities(protocol, transport)[0];
      assert.ok(security, `${protocol}+${transport} 至少要有一个可用安全层`);
      const skeleton = buildConfigSkeleton(protocol, transport, security);
      assert.equal(skeleton.streamSettings.network, transport);
      assert.equal(skeleton.streamSettings.security, security);
      assert.ok(PROTOCOL_MATRIX[protocol][transport]);
    }
  }
});

test("generated REALITY keys are clamped and URL-safe", () => {
  for (let index = 0; index < 20; index += 1) {
    const key = generateRealityPrivateKey();
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    const bytes = Buffer.from(key, "base64url");
    assert.equal(bytes.length, 32);
    assert.equal(bytes[0] & 7, 0, "最低 3 位必须清零");
    assert.equal(bytes[31] & 128, 0, "最高位必须清零");
    assert.equal(bytes[31] & 64, 64, "次高位必须置 1");
  }
});

test("REALITY private key validation accepts base64 variants and rejects empties", () => {
  assert.equal(isValidRealityPrivateKey(RFC7748_PRIVATE_KEY), true);
  assert.equal(isValidRealityPrivateKey(RFC7748_PRIVATE_KEY_STANDARD), true);
  assert.equal(isValidRealityPrivateKey(` ${RFC7748_PRIVATE_KEY} `), true);
  assert.equal(isValidRealityPrivateKey(""), false);
  assert.equal(isValidRealityPrivateKey("   "), false);
  assert.equal(isValidRealityPrivateKey("not-a-valid-reality-key"), false);
  assert.equal(isValidRealityPrivateKey("AAAA"), false);
  assert.equal(
    isValidRealityPrivateKey(Buffer.alloc(16).toString("base64")),
    false,
  );
});

test("realityPrivateKeyIssue flags missing or invalid REALITY keys on nodes", () => {
  const valid = buildConfigSkeleton("vless", "tcp", "reality");
  assert.equal(
    realityPrivateKeyIssue({ security: "reality", config: valid }),
    null,
  );
  // 非 REALITY 节点不参与这个检查。
  assert.equal(
    realityPrivateKeyIssue({
      security: "tls",
      config: { streamSettings: { realitySettings: { privateKey: "" } } },
    }),
    null,
  );
  // 空 / 缺失私钥：节点 apply 时会被跳过。
  assert.equal(
    realityPrivateKeyIssue({
      security: "reality",
      config: {
        streamSettings: { realitySettings: { privateKey: "" } },
      },
    }),
    "missing",
  );
  assert.equal(
    realityPrivateKeyIssue({ security: "reality", config: {} }),
    "missing",
  );
  // 解码失败：32 字节以外的 base64 也不算有效私钥。
  assert.equal(
    realityPrivateKeyIssue({
      security: "reality",
      config: {
        streamSettings: { realitySettings: { privateKey: "AAAA" } },
      },
    }),
    "invalid",
  );
  // 历史写法 `stream` 同样能识别有效私钥。
  assert.equal(
    realityPrivateKeyIssue({
      security: "reality",
      config: {
        stream: { realitySettings: { privateKey: RFC7748_PRIVATE_KEY } },
      },
    }),
    null,
  );
});
