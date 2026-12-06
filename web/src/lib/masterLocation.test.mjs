import assert from "node:assert/strict";
import test from "node:test";
import {
  isValidMasterCountryInput,
  isValidMasterGeoUrlInput,
  masterCountryDisplay,
  masterLocationErrorField,
  masterLocationPatch,
  masterLocationSupported,
  normalizeMasterCountryOverride,
} from "./masterLocation.ts";

test("masterLocationSupported detects the new keys and degrades on old backends", () => {
  assert.equal(masterLocationSupported(undefined), false);
  assert.equal(masterLocationSupported(null), false);
  assert.equal(masterLocationSupported({}), false);
  // 任意一个键存在即认为后端支持（当前后端总是返回全部）。
  assert.equal(
    masterLocationSupported({ master_country_override: "" }),
    true,
  );
  assert.equal(
    masterLocationSupported({ master_country_detected: "JP" }),
    true,
  );
  assert.equal(masterLocationSupported({ master_geo_auto: true }), true);
  assert.equal(masterLocationSupported({ master_geo_url: "" }), true);
  assert.equal(
    masterLocationSupported({ public_master_location: false }),
    true,
  );
});

test("manual country input accepts empty or exactly two ASCII letters", () => {
  assert.equal(isValidMasterCountryInput(""), true);
  assert.equal(isValidMasterCountryInput("  "), true);
  assert.equal(isValidMasterCountryInput("jp"), true);
  assert.equal(isValidMasterCountryInput(" CN "), true);
  assert.equal(isValidMasterCountryInput("CHN"), false);
  assert.equal(isValidMasterCountryInput("C"), false);
  assert.equal(isValidMasterCountryInput("1A"), false);
  assert.equal(isValidMasterCountryInput("中国"), false);
});

test("geo endpoint accepts empty or https URLs only", () => {
  assert.equal(isValidMasterGeoUrlInput(""), true);
  assert.equal(isValidMasterGeoUrlInput("  "), true);
  assert.equal(
    isValidMasterGeoUrlInput("https://www.cloudflare.com/cdn-cgi/trace"),
    true,
  );
  assert.equal(isValidMasterGeoUrlInput("https://geo.example.test"), true);
  assert.equal(isValidMasterGeoUrlInput("http://geo.example.test"), false);
  assert.equal(isValidMasterGeoUrlInput("ftp://geo.example.test"), false);
  assert.equal(isValidMasterGeoUrlInput("not a url"), false);
  // 与后端一致：拒绝带凭据的地址，避免把用户名密码发到探测端点。
  assert.equal(isValidMasterGeoUrlInput("https://a:b@geo.example.test"), false);
});

test("override normalizes case and falls back to automatic when invalid", () => {
  assert.equal(normalizeMasterCountryOverride(" jp "), "JP");
  assert.equal(normalizeMasterCountryOverride(""), "");
  assert.equal(normalizeMasterCountryOverride("CHN"), "");
  assert.equal(normalizeMasterCountryOverride("1A"), "");
});

test("detected country display returns name + code and never guesses", () => {
  assert.equal(masterCountryDisplay(""), null);
  assert.equal(masterCountryDisplay(null), null);
  assert.equal(masterCountryDisplay("CHN"), null);
  assert.equal(masterCountryDisplay("1A"), null);
  const jp = masterCountryDisplay(" jp ", "zh-CN");
  assert.equal(jp?.code, "JP");
  assert.ok(jp?.name);
  // 非白名单地区代码仍展示代码本身，不误报成别的国家。
  const unknown = masterCountryDisplay("QQ", "zh-CN");
  assert.deepEqual(unknown, { code: "QQ", name: "QQ" });
});

test("backend error codes map back to the two editable fields", () => {
  assert.equal(
    masterLocationErrorField("settings.master_country_override_invalid"),
    "master_country_override",
  );
  assert.equal(
    masterLocationErrorField("settings.master_geo_url_invalid"),
    "master_geo_url",
  );
  assert.equal(masterLocationErrorField("settings.unknown_key"), null);
  assert.equal(masterLocationErrorField("master_geo_url_invalid"), null);
  assert.equal(masterLocationErrorField(null), null);
});

test("patch submits only the four writable keys and never the detected value", () => {
  assert.deepEqual(masterLocationPatch({}, false), {});
  const supported = masterLocationPatch(
    {
      master_country_override: " de ",
      master_geo_auto: false,
      master_geo_url: "  https://geo.example.test/trace  ",
      public_master_location: true,
    },
    true,
  );
  assert.deepEqual(supported, {
    master_country_override: "DE",
    master_geo_auto: false,
    master_geo_url: "https://geo.example.test/trace",
    public_master_location: 1,
  });
  assert.equal("master_country_detected" in supported, false);

  // 清空人工覆盖 = 回自动；公开开关关 = 0（契约固定 0/1）。
  const automatic = masterLocationPatch(
    {
      master_country_override: "  ",
      master_geo_auto: true,
      master_geo_url: "",
      public_master_location: false,
    },
    true,
  );
  assert.deepEqual(automatic, {
    master_country_override: "",
    master_geo_auto: true,
    master_geo_url: "",
    public_master_location: 0,
  });
});
