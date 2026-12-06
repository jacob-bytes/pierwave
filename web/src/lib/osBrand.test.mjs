import assert from "node:assert/strict";
import test from "node:test";
import { osBrand } from "./osBrand.ts";

test("osBrand maps every supported distribution case-insensitively", () => {
  const cases = [
    ["ubuntu", "Ubuntu", "22.04.3 LTS", "#E95420"],
    ["debian", "Debian GNU/Linux", "12", "#A81D33"],
    ["alpine", "Alpine Linux", "3.19", "#0D597F"],
    ["arch", "Arch Linux", null, "#1793D1"],
    ["centos", "CentOS Linux", "7", "#932279"],
    ["rocky", "Rocky Linux", "9.3", "#10B981"],
    ["alma", "AlmaLinux", "9.3", "#0B6E99"],
    ["fedora", "Fedora Linux", "39", "#51A2DA"],
    ["windows", "Microsoft Windows Server", "2022", "#0078D4"],
    ["opensuse", "openSUSE Leap", "15.5", "#73BA25"],
    ["redhat", "Red Hat Enterprise Linux", "9.3", "#EE0000"],
    ["macos", "macOS", "14.5", "#6E6E73"],
    ["macos", "Mac OS X", "10.15", "#6E6E73"],
    ["macos", "Darwin", "23.5", "#6E6E73"],
  ];

  for (const [kind, osName, osVersion, color] of cases) {
    const brand = osBrand({ os_name: osName, os_version: osVersion });
    assert.equal(brand.kind, kind, `${osName} ${osVersion ?? ""}`);
    assert.equal(brand.color, color, `${kind} 品牌色`);
  }
});

test("osBrand is case- and whitespace-insensitive", () => {
  assert.equal(
    osBrand({ os_name: "  dEbIaN gNu/LiNuX ", os_version: " 12 " }).kind,
    "debian",
  );
  assert.equal(osBrand({ os_name: "UBUNTU" }).kind, "ubuntu");
  assert.equal(osBrand({ os_name: "FEDORA LINUX" }).kind, "fedora");
  assert.equal(osBrand({ os_name: "ROCKY LINUX" }).kind, "rocky");
});

test("osBrand reads the version when os_name carries no brand", () => {
  assert.equal(
    osBrand({ os_name: "Linux", os_version: "Ubuntu 22.04.3 LTS" }).kind,
    "ubuntu",
  );
  assert.equal(
    osBrand({ os_name: "GNU/Linux", os_version: "CentOS Stream 9" }).kind,
    "centos",
  );
});

test("osBrand returns the neutral fallback for unknown or empty names", () => {
  for (const fields of [
    {},
    { os_name: null, os_version: null },
    { os_name: "", os_version: "" },
    { os_name: "   ", os_version: "  " },
    { os_name: "NixOS", os_version: "24.05" },
    { os_name: "Gentoo", os_version: "2.15" },
    { os_name: "Linux", os_version: "6.6.1" },
  ]) {
    const brand = osBrand(fields);
    assert.equal(brand.kind, "unknown", JSON.stringify(fields));
    assert.equal(brand.color, null, "未知品牌不能编造颜色");
    assert.equal(brand.initial, null, "未知品牌不能编造首字母");
  }
});

test("only the initial-circle brands expose a letter", () => {
  assert.equal(osBrand({ os_name: "CentOS Linux" }).initial, "C");
  assert.equal(osBrand({ os_name: "Rocky Linux" }).initial, "R");
  assert.equal(osBrand({ os_name: "AlmaLinux" }).initial, "A");
  assert.equal(osBrand({ os_name: "Fedora Linux" }).initial, "F");
  for (const name of [
    "Ubuntu",
    "Debian GNU/Linux",
    "Alpine Linux",
    "Arch Linux",
    "Microsoft Windows Server",
    "macOS",
  ]) {
    assert.equal(osBrand({ os_name: name }).initial, null, name);
  }
});
