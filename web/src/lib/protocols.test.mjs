import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedSecurities,
  allowedTransports,
  buildConfigSkeleton,
  combinationSupported,
  generateRealityPrivateKey,
  isCombinationAllowed,
  isIpLiteral,
  isValidSni,
  isValidRealityPrivateKey,
  nodeCombo,
  nodeSni,
  NODE_PROTOCOLS,
  NODE_SECURITIES,
  NODE_TRANSPORTS,
  PROTOCOL_MATRIX,
  realityPrivateKeyIssue,
  withNodeSni,
  withNodeStream,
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

test("nodeCombo keeps the real legacy protocol / transport / security", () => {
  // 旧 SOCKS 绝不能显示成 VLESS。
  assert.deepEqual(
    nodeCombo({ protocol: "socks", transport: "tcp", security: "none" }),
    { protocol: "socks", transport: "tcp", security: "none" },
  );
  // 被 Xray 26 移除的传输也要原样显示，编辑时才能改到受支持组合。
  assert.deepEqual(
    nodeCombo({ protocol: "vless", transport: "h2", security: "tls" }),
    { protocol: "vless", transport: "h2", security: "tls" },
  );
  // 历史 ss 别名归一成能力表里的 shadowsocks。
  assert.deepEqual(
    nodeCombo({ protocol: "ss", transport: "ws", security: "none" }),
    { protocol: "shadowsocks", transport: "ws", security: "none" },
  );
  assert.deepEqual(nodeCombo(null), {
    protocol: "vless",
    transport: "tcp",
    security: "none",
  });
});

test("legacy combinations are not supported, and editing rewrites the fragment", () => {
  assert.equal(combinationSupported("socks", "tcp", "none"), false);
  assert.equal(combinationSupported("vless", "h2", "none"), false);
  assert.equal(combinationSupported("trojan", "ws", "none"), false);
  assert.equal(combinationSupported("vless", "tcp", "reality"), true);
  assert.equal(combinationSupported("trojan", "ws", "tls"), true);

  const legacy = {
    settings: { clients: [], auth: "noauth" },
    stream: {
      network: "http",
      security: "none",
      httpSettings: { path: "/old" },
    },
  };
  const next = withNodeStream(legacy, "ws", "tls");
  assert.equal(next.stream, undefined, "旧 stream 写法迁到 streamSettings");
  assert.equal(next.streamSettings.network, "ws");
  assert.equal(next.streamSettings.security, "tls");
  assert.equal(typeof next.streamSettings.tlsSettings, "object");
  assert.deepEqual(next.settings, legacy.settings, "settings 不能被顺手改丢");
});

test("switching a legacy trojan+REALITY node away from REALITY keeps its REALITY config", () => {
  // 存量 trojan+REALITY 改协议后默认安全层落到 none；旧 REALITY 私钥 / 域名 /
  // 目标必须留在片段里，选回 REALITY 时不能再生成占位骨架。
  const realitySettings = {
    show: true,
    dest: "target.example.com:443",
    xver: 1,
    serverNames: ["cdn.example.com"],
    privateKey: RFC7748_PRIVATE_KEY,
    shortIds: ["abcd1234", "ef"],
    fingerprint: "chrome",
  };
  const legacy = {
    settings: { clients: [] },
    stream: {
      network: "tcp",
      security: "reality",
      realitySettings,
      tcpSettings: { header: { type: "none" } },
    },
  };

  const afterProtocolChange = withNodeStream(legacy, "tcp", "none");
  assert.equal(afterProtocolChange.stream, undefined, "旧 stream 迁移到 streamSettings");
  assert.equal(afterProtocolChange.streamSettings.network, "tcp");
  assert.equal(afterProtocolChange.streamSettings.security, "none");
  assert.deepEqual(
    afterProtocolChange.streamSettings.realitySettings,
    realitySettings,
    "改协议 / 安全层不能删除已有 REALITY 设置",
  );

  const backToReality = withNodeStream(afterProtocolChange, "tcp", "reality");
  assert.deepEqual(
    backToReality.streamSettings.realitySettings,
    realitySettings,
    "选回 REALITY 必须复用原私钥 / 域名 / 目标，而不是占位值",
  );
  assert.equal(backToReality.streamSettings.realitySettings.privateKey, RFC7748_PRIVATE_KEY);
  assert.notDeepEqual(backToReality.streamSettings.realitySettings.serverNames, [
    "www.example.com",
  ]);

  // 经过 TLS 来回也一样保留。
  const viaTls = withNodeStream(afterProtocolChange, "tcp", "tls");
  assert.deepEqual(viaTls.streamSettings.realitySettings, realitySettings);
  assert.deepEqual(
    withNodeStream(viaTls, "tcp", "reality").streamSettings.realitySettings,
    realitySettings,
  );
});

test("SNI validation matches the backend DNS-name rules", () => {
  for (const good of [
    "www.example.com",
    "hop1.example.com",
    "a-b.example.com",
    "localhost",
  ]) {
    assert.equal(isValidSni(good), true, good);
  }
  for (const bad of [
    "",
    " example.com",
    "example.com ",
    "example..com",
    "example.com.",
    "-a.com",
    "a-.com",
    "a_b.com",
    "*.example.com",
    "1.2.3.4",
    "2001:db8::1",
  ]) {
    assert.equal(isValidSni(bad), false, bad);
  }
  assert.equal(isIpLiteral("1.2.3.4"), true);
  assert.equal(isIpLiteral("[2001:db8::1]"), true);
  assert.equal(isIpLiteral("hop1.example.com"), false);
});

test("TLS SNI lives in tlsSettings.serverName and round-trips through the form helper", () => {
  const skeleton = buildConfigSkeleton("trojan", "tcp", "tls");
  assert.equal(nodeSni(skeleton, "tls"), "");

  const withSni = withNodeSni(skeleton, "tls", "  edge.example.com ");
  assert.equal(withSni.streamSettings.tlsSettings.serverName, "edge.example.com");
  assert.equal(nodeSni(withSni, "tls"), "edge.example.com");
  // 其它 TLS 参数不受影响。
  assert.deepEqual(
    withSni.streamSettings.tlsSettings,
    { ...skeleton.streamSettings.tlsSettings, serverName: "edge.example.com" },
  );
  // 输入对象不能被就地修改（表单会同时保留旧文本做 dirty 判断）。
  assert.equal(skeleton.streamSettings.tlsSettings.serverName, "");
});

test("REALITY SNI writes serverNames[0], keeps extra names and feeds subscriptions", () => {
  const skeleton = buildConfigSkeleton("vless", "tcp", "reality");
  const current = withNodeSni(skeleton, "reality", "reality.example.com");
  assert.deepEqual(current.streamSettings.realitySettings.serverNames, [
    "reality.example.com",
  ]);
  assert.equal(nodeSni(current, "reality"), "reality.example.com");

  // 多域名时只改第一项，其余保留；订阅读取的正是 serverNames[0]。
  const multi = structuredClone(current);
  multi.streamSettings.realitySettings.serverNames = [
    "reality.example.com",
    "backup.example.com",
  ];
  const updated = withNodeSni(multi, "reality", "cdn.example.com");
  assert.deepEqual(updated.streamSettings.realitySettings.serverNames, [
    "cdn.example.com",
    "backup.example.com",
  ]);
  assert.deepEqual(
    structuredClone(updated.streamSettings.realitySettings).privateKey,
    skeleton.streamSettings.realitySettings.privateKey,
    "Private key / shortIds / dest must be preserved",
  );
  assert.deepEqual(updated.streamSettings.realitySettings.shortIds, [""]);
});

test("legacy stream spelling is supported and unknown security is a no-op", () => {
  const legacy = {
    settings: { clients: [] },
    stream: {
      network: "tcp",
      security: "tls",
      tlsSettings: { serverName: "old.example.com", fingerprint: "chrome" },
    },
  };
  assert.equal(nodeSni(legacy, "tls"), "old.example.com");
  const next = withNodeSni(legacy, "tls", "new.example.com");
  assert.equal(next.stream.tlsSettings.serverName, "new.example.com");
  assert.equal(next.stream.tlsSettings.fingerprint, "chrome");
  assert.equal(next.streamSettings, undefined);
  assert.equal(nodeSni(next, "tls"), "new.example.com");

  const plain = { settings: {} };
  assert.deepEqual(withNodeSni(plain, "none", "x.example.com"), plain);
  assert.equal(nodeSni(plain, "none"), "");
});
