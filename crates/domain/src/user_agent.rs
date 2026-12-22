//! 轻量 User-Agent 归类 / Lightweight User-Agent classification.
//!
//! 不引入 `ua-parser` 这类重依赖：这里只需要回答三个问题——
//!
//! 1. 拉订阅的是哪类客户端：`clash` / `singbox` / `v2rayn` / `shadowrocket` /
//!    `browser` / `other`；
//! 2. 登录设备是什么浏览器 / 系统：`Chrome` / `Safari` / `Firefox` / `Edge` /
//!    `curl` / `other`，`macOS` / `Windows` / `Linux` / `iOS` / `Android` / `other`；
//! 3. 这个 UA 是不是脚本 / 爬虫（[`is_automation`]），供订阅泄露启发式使用。
//!
//! 归类结果只用于展示与告警文案，**不参与鉴权、计费或任何安全判断**，
//! 所以规则刻意保持简单、可测：宁可按「other」兜底，也不写脆弱的黑魔法。
//!
//! English: dependency-free UA classification for subscription fetch logs and
//! sign-in history, plus an [`is_automation`] check used by the subscription
//! leak heuristic. The result is display/alert metadata only; it never feeds
//! authentication, billing or any security decision.

/// UA 存库上限：够区分设备，又不给日志表塞一整段离谱的请求头。
pub const MAX_USER_AGENT_CHARS: usize = 512;

/// 拉订阅的客户端类别；字符串值直接落库 / 出现在 API 响应里。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Client {
    Clash,
    Singbox,
    V2rayN,
    Shadowrocket,
    Browser,
    Other,
}

impl Client {
    pub fn as_str(self) -> &'static str {
        match self {
            Client::Clash => "clash",
            Client::Singbox => "singbox",
            Client::V2rayN => "v2rayn",
            Client::Shadowrocket => "shadowrocket",
            Client::Browser => "browser",
            Client::Other => "other",
        }
    }

    /// 按 UA 归类；`None` / 空串 / 不认识的一律 `other`。
    ///
    /// 先匹配具体客户端再匹配浏览器：有些 Clash 系客户端会把自己的 UA 伪装成
    /// `Mozilla/...`，先判浏览器会把它们错归成 `browser`。`stash` 使用 Clash
    /// 配置格式，归入 `clash`；`v2rayng`（Android）与 `v2rayN`（Windows）同归
    /// `v2rayn`。
    pub fn classify(user_agent: Option<&str>) -> Self {
        let Some(raw) = user_agent else {
            return Client::Other;
        };
        let ua = raw.to_ascii_lowercase();
        if ua.contains("shadowrocket") {
            Client::Shadowrocket
        } else if ua.contains("clash") || ua.contains("mihomo") || ua.contains("stash") {
            Client::Clash
        } else if ua.contains("sing-box") || ua.contains("singbox") {
            Client::Singbox
        } else if ua.contains("v2rayn") || ua.contains("v2rayng") || ua.contains("v2ray") {
            Client::V2rayN
        } else if is_browser_ua(&ua) {
            Client::Browser
        } else {
            Client::Other
        }
    }
}

fn is_browser_ua(ua: &str) -> bool {
    [
        "mozilla/",
        "applewebkit/",
        "gecko/",
        "chrome/",
        "safari/",
        "firefox/",
        "edg/",
        "opr/",
    ]
    .iter()
    .any(|token| ua.contains(token))
}

/// 登录设备摘要：浏览器 + 操作系统，均为固定枚举字符串。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UaInfo {
    pub browser: &'static str,
    pub os: &'static str,
}

impl UaInfo {
    pub const OTHER: UaInfo = UaInfo {
        browser: "other",
        os: "other",
    };
}

/// 解析登录 UA；无法识别时字段回落 `other`。
///
/// 顺序很关键：Edge 的 UA 同时含 `Chrome/` 与 `Safari/`，Chrome 的 UA 也含
/// `Safari/`，所以必须按 `Edge → Firefox → Chrome → Safari` 判定。
pub fn parse(user_agent: Option<&str>) -> UaInfo {
    let Some(raw) = user_agent else {
        return UaInfo::OTHER;
    };
    let ua = raw.to_ascii_lowercase();

    let browser = if ua.contains("edg/") || ua.contains("edga/") || ua.contains("edgios/") {
        "Edge"
    } else if ua.contains("fxios/") || ua.contains("firefox/") {
        "Firefox"
    } else if ua.contains("crios/") || ua.contains("chrome/") || ua.contains("chromium/") {
        "Chrome"
    } else if ua.contains("safari/") {
        "Safari"
    } else if ua.contains("curl/") {
        "curl"
    } else {
        "other"
    };

    // iOS 必须在 macOS 之前判：iPadOS 的桌面版 UA 会带 `Macintosh`。
    // Android 必须在 Linux 之前判：Android UA 同样带 `Linux`。
    let os = if ua.contains("iphone") || ua.contains("ipad") || ua.contains("ipod") {
        "iOS"
    } else if ua.contains("android") {
        "Android"
    } else if ua.contains("windows") {
        "Windows"
    } else if ua.contains("macintosh") || ua.contains("mac os x") {
        "macOS"
    } else if ua.contains("linux") || ua.contains("x11") {
        "Linux"
    } else {
        "other"
    };

    UaInfo { browser, os }
}

/// 去首尾空白、截断到 [`MAX_USER_AGENT_CHARS`]；空串返回 `None`。
///
/// 按 `char` 截断而不是字节，避免在多字节 UTF-8 中间切出乱码。
pub fn normalize(user_agent: Option<&str>) -> Option<String> {
    let raw = user_agent?.trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.chars().take(MAX_USER_AGENT_CHARS).collect())
}

/// 归一化成「是否见过同一 UA」的比较键。
///
/// 与迁移 0074 的回填 SQL 保持同一口径：折叠 ASCII 空白（首尾与连续空白），
/// 再做 ASCII 小写。`None` / 空串 / 仅空白返回 `None`，调用方据此不把空 UA
/// 当成一台设备。
pub fn comparison_key(user_agent: Option<&str>) -> Option<String> {
    let raw = user_agent?;
    let mut key = String::with_capacity(raw.len());
    let mut pending_space = false;
    for ch in raw.chars() {
        if ch.is_ascii_whitespace() {
            if !key.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                key.push(' ');
                pending_space = false;
            }
            key.push(ch.to_ascii_lowercase());
        }
    }
    (!key.is_empty()).then_some(key)
}

/// 稳定的「登录环境」设备键：可识别的 browser + os **类型**，而非完整 UA。
///
/// 两者都已知（不是 `other`）时只保留类型：同一浏览器 / 系统类型升级版本不会
/// 换键，换浏览器或换系统类型则会。任一字段为 `other` 时回退
/// [`comparison_key`] 做整串 UA 归一比较；空 UA 仍返回 `None`（永不算新设备）。
///
/// 这是 UA 解析结果的近似，不是物理设备指纹：同一浏览器 / 系统类型上的两台
/// 机器会共享同一个键，隐私模式或 UA 隐瞒也仍按解析类型归类。
pub fn device_key(user_agent: Option<&str>) -> Option<String> {
    let info = parse(user_agent);
    if info.browser != "other" && info.os != "other" {
        Some(format!("browser-os:{}|{}", info.browser, info.os))
    } else {
        comparison_key(user_agent).map(|key| format!("ua:{key}"))
    }
}

/// 自动化 UA 的类别；`crawler_ua` 对两类采用不同阈值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutomationKind {
    /// 通用 HTTP 库 / 命令行工具（curl、wget、python-requests、okhttp、
    /// axios、go-http-client、java、winhttp 等）。用户用脚本正常拉订阅也会
    /// 命中，单独出现不足以告警，需要「同一 10 分钟窗口内至少 2 个不同 IP」
    /// 作为第二信号。
    Library,
    /// 真正的爬虫 / 无头浏览器（搜索引擎 bot、HeadlessChrome、采集框架等）。
    /// 正常用户不会用这些 UA 拉订阅，单独出现即可告警。
    Bot,
}

/// 通用 HTTP 库 / 命令行工具的 UA 片段（小写）。
///
/// 只覆盖「明显不是订阅客户端」的常见工具。判定刻意保守——订阅客户端
/// （clash / mihomo / sing-box / v2rayN / Shadowrocket）与普通浏览器一律不算，
/// 避免把正常用户报成泄露。
const LIBRARY_TOKENS: &[&str] = &[
    "curl/",
    "wget/",
    "httpie/",
    "python-requests",
    "python-urllib",
    "python/",
    "aiohttp/",
    "httpx/",
    "libwww-perl",
    "go-http-client",
    "okhttp/",
    "java/",
    "apache-httpclient",
    "node-fetch",
    "axios/",
    "undici/",
    "powershell",
    "winhttp",
    "postmanruntime",
    "insomnia/",
];

/// 无头浏览器 / 采集框架 / 扫描器的 UA 片段（小写）。
///
/// 与通用 HTTP 库分开：这类工具正常用户几乎不会用来拉订阅，可以单独触发
/// `crawler_ua`。
const BOT_FRAMEWORK_TOKENS: &[&str] = &[
    "phantomjs",
    "puppeteer",
    "playwright",
    "selenium",
    "scrapy",
    "mechanize",
    "masscan",
    "nmap",
    "headless",
    "spider",
    "crawl",
    "slurp",
];

/// 已知搜索引擎 / 社交平台的 bot 名称（小写）。
///
/// 单独列出而不是用裸 `bot` 子串：CUBOT 等安卓手机品牌名里也含 `bot`，
/// 子串匹配会把正常手机用户误判成爬虫。
const BOT_TOKENS: &[&str] = &[
    "googlebot",
    "bingbot",
    "baiduspider",
    "yandexbot",
    "duckduckbot",
    "facebookexternalhit",
    "twitterbot",
    "applebot",
    "ahrefsbot",
    "semrushbot",
    "mj12bot",
    "dotbot",
    "petalbot",
    "bytespider",
    "gptbot",
    "claudebot",
    "ccbot",
    "perplexitybot",
    "amazonbot",
    "ia_archiver",
    "exabot",
    "sogou",
    "yisou",
];

/// 归类自动化 UA；普通浏览器、订阅客户端、空 UA 返回 `None`。
///
/// 先判 bot / 无头浏览器，再判通用 HTTP 库：`HeadlessChrome` 同时含
/// `chrome/` 和 `headless`，顺序反了会被当成普通浏览器或库。
pub fn automation_kind(user_agent: Option<&str>) -> Option<AutomationKind> {
    let raw = user_agent?;
    let ua = raw.trim().to_ascii_lowercase();
    if ua.is_empty() {
        return None;
    }
    // 裸 `bot` 子串误伤太多（CUBOT 手机、Rebot 等），只认「bot 作为独立
    // 产品名」的形态：`SomeBot/1.0`、`SomeBot`、`bot/1.0`、`bot`。
    let bot_like = ua == "bot"
        || ua.starts_with("bot/")
        || ua.contains("bot/")
        || ua.ends_with("bot")
        || BOT_TOKENS.iter().any(|token| ua.contains(token))
        || BOT_FRAMEWORK_TOKENS.iter().any(|token| ua.contains(token));
    if bot_like {
        return Some(AutomationKind::Bot);
    }
    if ua == "curl" || ua == "wget" || LIBRARY_TOKENS.iter().any(|token| ua.contains(token)) {
        return Some(AutomationKind::Library);
    }
    None
}

/// UA 是否来自脚本 / 爬虫 / 自动化工具。
///
/// 保留给「只要知道是不是自动化」的调用方；需要区分通用库与真正 bot 时用
/// [`automation_kind`]。**只提醒、不拦截**：命中不代表链接一定泄露，也不能
/// 作为封禁依据（订阅客户端与 VPN 的 UA 同样可能被伪造）。
/// `None` / 空串 / 仅空白一律返回 `false`。
pub fn is_automation(user_agent: Option<&str>) -> bool {
    automation_kind(user_agent).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscription_clients_are_classified_by_product_token() {
        let cases = [
            ("clash-verge/v1.7.7", Client::Clash),
            ("mihomo/1.18.0", Client::Clash),
            ("Stash/2.4.0 CFNetwork/1494", Client::Clash),
            ("sing-box 1.9.0", Client::Singbox),
            ("SFA/1.9.0 (sing-box)", Client::Singbox),
            ("v2rayN/6.42", Client::V2rayN),
            ("V2RayNG/1.8.5", Client::V2rayN),
            ("Shadowrocket/1.0 CFNetwork/1494", Client::Shadowrocket),
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
                Client::Browser,
            ),
            ("curl/8.5.0", Client::Other),
            ("", Client::Other),
        ];
        for (ua, expected) in cases {
            assert_eq!(Client::classify(Some(ua)), expected, "UA: {ua}");
        }
        assert_eq!(Client::classify(None), Client::Other);
    }

    #[test]
    fn specific_clients_win_over_a_spoofed_browser_prefix() {
        // 先判浏览器会把这类 UA 错归成 browser。
        assert_eq!(
            Client::classify(Some("Mozilla/5.0 Clash/2.0")),
            Client::Clash
        );
    }

    #[test]
    fn client_strings_match_the_api_contract() {
        assert_eq!(Client::Clash.as_str(), "clash");
        assert_eq!(Client::Singbox.as_str(), "singbox");
        assert_eq!(Client::V2rayN.as_str(), "v2rayn");
        assert_eq!(Client::Shadowrocket.as_str(), "shadowrocket");
        assert_eq!(Client::Browser.as_str(), "browser");
        assert_eq!(Client::Other.as_str(), "other");
    }

    #[test]
    fn login_browser_detection_respects_precedence() {
        let edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                    (KHTML, like Gecko) Chrome/122.0 Safari/537.36 Edg/122.0";
        let chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                      (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
        let firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:123.0) Gecko/20100101 Firefox/123.0";
        let safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 \
                      (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
        let ios_chrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) \
                          AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/122.0 Mobile/15E148 \
                          Safari/604.1";

        assert_eq!(parse(Some(edge)).browser, "Edge");
        assert_eq!(parse(Some(chrome)).browser, "Chrome");
        assert_eq!(parse(Some(firefox)).browser, "Firefox");
        assert_eq!(parse(Some(safari)).browser, "Safari");
        assert_eq!(parse(Some(ios_chrome)).browser, "Chrome");
        assert_eq!(parse(Some("curl/8.5.0")).browser, "curl");
        assert_eq!(parse(Some("TestBrowser/1.0")).browser, "other");
        assert_eq!(parse(None).browser, "other");
    }

    #[test]
    fn login_os_detection_respects_precedence() {
        let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) \
                      AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 \
                      Safari/604.1";
        let ipad_desktop = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
                            AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
        let android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 \
                       (KHTML, like Gecko) Chrome/122.0 Mobile Safari/537.36";
        let windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                       (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
        let macos = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                     (KHTML, like Gecko) Chrome/122.0 Safari/537.36";
        let linux = "Mozilla/5.0 (X11; Linux x86_64; rv:123.0) Gecko/20100101 Firefox/123.0";

        assert_eq!(parse(Some(iphone)).os, "iOS");
        assert_eq!(parse(Some(ipad_desktop)).os, "macOS");
        assert_eq!(parse(Some(android)).os, "Android");
        assert_eq!(parse(Some(windows)).os, "Windows");
        assert_eq!(parse(Some(macos)).os, "macOS");
        assert_eq!(parse(Some(linux)).os, "Linux");
        assert_eq!(parse(Some("curl/8.5.0")).os, "other");
        assert_eq!(parse(None), UaInfo::OTHER);
    }

    #[test]
    fn automation_user_agents_are_detected() {
        for ua in [
            "curl/8.5.0",
            "curl",
            "  CURL/8.5.0  ",
            "Wget/1.21.4",
            "python-requests/2.31.0",
            "Python-urllib/3.11",
            "aiohttp/3.9.1",
            "okhttp/4.12.0",
            "Go-http-client/2.0",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
             (KHTML, like Gecko) HeadlessChrome/122.0.0.0 Safari/537.36",
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "SomeBot/1.0",
            "Scrapy/2.11.0 (+https://scrapy.org)",
            "facebookexternalhit/1.1",
        ] {
            assert!(is_automation(Some(ua)), "应判定为自动化：{ua}");
        }
    }

    #[test]
    fn browsers_and_subscription_clients_are_not_automation() {
        for ua in [
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) \
             AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 \
             Safari/604.1",
            "clash-verge/v1.7.7",
            "mihomo/1.18.0",
            "sing-box 1.9.0",
            "v2rayN/6.42",
            "Shadowrocket/1.0 CFNetwork/1494",
            // CUBOT 是安卓手机品牌，裸 `bot` 子串不能命中。
            "Mozilla/5.0 (Linux; Android 9; CUBOT X19) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/122.0 Mobile Safari/537.36",
        ] {
            assert!(!is_automation(Some(ua)), "不应判定为自动化：{ua}");
        }
    }

    #[test]
    fn automation_kind_separates_generic_libraries_from_bots() {
        for ua in [
            "curl/8.5.0",
            "  CURL/8.5.0  ",
            "Wget/1.21.4",
            "python-requests/2.31.0",
            "okhttp/4.12.0",
            "axios/1.6.0",
            "Go-http-client/2.0",
            "Java/17.0.1",
            "WinHTTP",
        ] {
            assert_eq!(
                automation_kind(Some(ua)),
                Some(AutomationKind::Library),
                "通用库应单独归类：{ua}"
            );
        }
        for ua in [
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
             (KHTML, like Gecko) HeadlessChrome/122.0.0.0 Safari/537.36",
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "bingbot/2.0",
            "Scrapy/2.11.0 (+https://scrapy.org)",
            "facebookexternalhit/1.1",
        ] {
            assert_eq!(
                automation_kind(Some(ua)),
                Some(AutomationKind::Bot),
                "爬虫 / 无头浏览器应单独归类：{ua}"
            );
        }
        assert_eq!(automation_kind(None), None);
        assert_eq!(automation_kind(Some("   ")), None);
        assert_eq!(
            automation_kind(Some(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
                 AppleWebKit/537.36 Chrome/122.0 Safari/537.36"
            )),
            None
        );
        assert_eq!(automation_kind(Some("clash-verge/v1.7.7")), None);
    }

    #[test]
    fn comparison_key_folds_case_and_ascii_whitespace() {
        assert_eq!(comparison_key(None), None);
        assert_eq!(comparison_key(Some("   ")), None);
        assert_eq!(
            comparison_key(Some("  Mozilla/5.0\tChrome/122.0 \n")).as_deref(),
            Some("mozilla/5.0 chrome/122.0")
        );
        assert_eq!(
            comparison_key(Some("mozilla/5.0   CHROME/122.0")).as_deref(),
            Some("mozilla/5.0 chrome/122.0"),
            "连续空白折叠成一个空格"
        );
        assert_eq!(
            comparison_key(Some("clash/1.0")),
            comparison_key(Some(" Clash/1.0 "))
        );
        assert_ne!(
            comparison_key(Some("clash/1.0")),
            comparison_key(Some("clash/2.0"))
        );
    }

    #[test]
    fn device_key_uses_browser_and_os_type_across_versions() {
        let chrome_mac_122 = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
            AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
        let chrome_mac_123 = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
            AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";
        let safari_mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
            AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
        let chrome_windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
            AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

        assert_eq!(
            device_key(Some(chrome_mac_122)),
            device_key(Some(chrome_mac_123)),
            "Chrome 版本升级不能算新设备"
        );
        assert_ne!(
            device_key(Some(chrome_mac_122)),
            device_key(Some(safari_mac)),
            "同系统的不同浏览器是新设备"
        );
        assert_ne!(
            device_key(Some(chrome_mac_122)),
            device_key(Some(chrome_windows)),
            "同浏览器的不同系统是新设备"
        );
        assert_eq!(
            device_key(Some(chrome_mac_122)).as_deref(),
            Some("browser-os:Chrome|macOS")
        );

        // 空 UA 永远没有设备键。
        assert_eq!(device_key(None), None);
        assert_eq!(device_key(Some("")), None);
        assert_eq!(device_key(Some("  \t ")), None);

        // browser / os 任一识别不出来 → 回退归一化后的完整 UA。
        assert_eq!(
            device_key(Some("clash/1.0")),
            device_key(Some(" Clash/1.0 "))
        );
        assert_ne!(device_key(Some("clash/1.0")), device_key(Some("clash/2.0")));
        assert_eq!(
            device_key(Some("Mozilla/5.0 test")).as_deref(),
            Some("ua:mozilla/5.0 test")
        );
    }

    #[test]
    fn empty_user_agent_is_not_automation() {
        assert!(!is_automation(None));
        assert!(!is_automation(Some("")));
        assert!(!is_automation(Some("   ")));
    }

    #[test]
    fn normalize_trims_and_truncates_without_breaking_utf8() {
        assert_eq!(normalize(None), None);
        assert_eq!(normalize(Some("   ")), None);
        assert_eq!(
            normalize(Some("  clash/1.0  ")).as_deref(),
            Some("clash/1.0")
        );

        let long = "订".repeat(MAX_USER_AGENT_CHARS + 10);
        let normalized = normalize(Some(&long)).unwrap();
        assert_eq!(normalized.chars().count(), MAX_USER_AGENT_CHARS);
        assert!(normalized.chars().all(|ch| ch == '订'));
    }
}
