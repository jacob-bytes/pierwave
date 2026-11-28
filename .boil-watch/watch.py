#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Watch a WHMCS store page for newly listed products.

Usage: watch.py [--verbose] [--url URL]

Exit codes: 0 = ok (changed or not, see STATUS line), 3 = fetch/parse failure.
Output lines:
  STATUS=products|empty|error
  ALERT=...            (only when something changed vs. last snapshot)
  NOTE=...             (informational, e.g. stock/price changes)
"""

import argparse
import html as html_mod
import json
import os
import re
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "state.json")
LOG = os.path.join(HERE, "log.txt")
SNAPS = os.path.join(HERE, "snapshots")
TZ = timezone(timedelta(hours=8))

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def log(msg):
    line = "%s %s" % (datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S"), msg)
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def fetch(url, tries=3):
    last = None
    for i in range(tries):
        req = urllib.request.Request(url, headers={
            "User-Agent": UA,
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
        })
        try:
            with urllib.request.urlopen(req, timeout=25) as r:
                body = r.read().decode("utf-8", "replace")
                if r.status != 200:
                    raise RuntimeError("HTTP %s" % r.status)
                return body
        except Exception as e:  # noqa: BLE001
            last = e
            if i < tries - 1:
                time.sleep(2 + i * 3)
    raise RuntimeError("fetch failed: %r" % (last,))


def text(s):
    s = re.sub(r"<br\s*/?>", " / ", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    s = html_mod.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


def parse(body):
    """Return (status, products) where products maps id -> dict."""
    if 'id="products"' not in body:
        return "error", {}
    start = body.find('id="products"')
    end = body.find('<div class="modal fade" id="recommendationsModal"', start)
    region = body[start:end if end > 0 else start + 200000]

    cards = list(re.finditer(
        r'<div class="tt-single-product[^"]*"\s+id="product(\d+)"', region))
    products = {}
    for i, m in enumerate(cards):
        pid = m.group(1)
        chunk = region[m.start(): cards[i + 1].start() if i + 1 < len(cards) else len(region)]

        nm = re.search(r'id="product%s-name">(.*?)</h5>' % pid, chunk, re.S)
        name = text(nm.group(1)) if nm else "product-%s" % pid

        pm = re.search(r'<span class="price">(.*?)</span>', chunk, re.S)
        price = text(pm.group(1)) if pm else ""

        qm = re.search(r'class="qty[^"]*"[^>]*>\s*(\d+)', chunk, re.S)
        stock = int(qm.group(1)) if qm else None

        lm = re.search(r'<a[^>]*id="product%s-order-button"[^>]*>' % pid, chunk)
        href = ""
        if lm:
            h = re.search(r'href="([^"]*)"', lm.group(0))
            href = h.group(1) if h else ""

        dm = re.search(r'id="product%s-description">(.*?)</div>' % pid, chunk, re.S)
        desc = text(dm.group(1))[:400] if dm else ""

        soldout = bool(re.search(r"缺貨|缺货|售罄|sold\s*out|out\s*of\s*stock", chunk, re.I))
        if stock == 0:
            soldout = True

        products[pid] = {
            "name": name, "price": price, "stock": stock,
            "sold_out": soldout, "url": ("https://cloud.boil.network" + href) if href.startswith("/") else href,
            "desc": desc,
        }

    if products:
        return "products", products
    if re.search(r"不包含任何可見的產品|不包含任何可见的产品|does not contain any visible products",
                 body, re.I):
        return "empty", {}
    return "empty", {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=os.environ.get("WATCH_URL", "https://cloud.boil.network/store/festive-offer"))
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--label", default="節日特別提供")
    args = ap.parse_args()

    now = datetime.now(TZ)
    prev = {}
    if os.path.exists(STATE):
        try:
            prev = json.load(open(STATE, encoding="utf-8")).get("products", {})
        except Exception:  # noqa: BLE001
            prev = {}

    try:
        body = fetch(args.url)
    except Exception as e:  # noqa: BLE001
        print("STATUS=error")
        print("NOTE=fetch failed: %s" % e)
        log("ERROR fetch %s" % e)
        return 3

    try:
        status, products = parse(body)
    except Exception as e:  # noqa: BLE001
        print("STATUS=error")
        print("NOTE=parse failed: %s" % e)
        log("ERROR parse %s" % e)
        return 3

    if status == "error":
        print("STATUS=error")
        print("NOTE=page structure unrecognised (no #products container)")
        log("ERROR structure")
        return 3

    added = [pid for pid in products if pid not in prev]
    removed = [pid for pid in prev if pid not in products]
    changed = []
    for pid in products:
        if pid in prev:
            a, b = products[pid], prev[pid]
            if (a["stock"], a["price"], a["sold_out"], a["name"]) != (
                    b.get("stock"), b.get("price"), b.get("sold_out"), b.get("name")):
                changed.append(pid)

    print("STATUS=%s" % status)
    for pid in sorted(added, key=int):
        p = products[pid]
        line = "ALERT=NEW|%s|%s|%s|stock=%s|%s" % (
            pid, p["name"], p["price"], p["stock"], p["url"])
        print(line)
        log(line)
    for pid in sorted(changed, key=int):
        p, o = products[pid], prev[pid]
        line = "NOTE=CHANGED|%s|%s|%s|stock %s->%s|%s|%s" % (
            pid, p["name"], p["price"], o.get("stock"), p["stock"], o.get("price"), p["url"])
        print(line)
        log(line)
    for pid in sorted(removed, key=int):
        line = "NOTE=REMOVED|%s|%s" % (pid, prev[pid].get("name", "?"))
        print(line)
        log(line)

    changed_any = bool(added or removed or changed)
    if args.verbose or changed_any:
        summary = "products=%d" % len(products)
        print("NOTE=SUMMARY|%s|%s" % (summary, "changed" if changed_any else "same"))
        log("CHECK %s %s %s" % (status, summary, "changed" if changed_any else "same"))

    if changed_any:
        os.makedirs(SNAPS, exist_ok=True)
        snap = os.path.join(SNAPS, now.strftime("%Y%m%d-%H%M%S") + ".html")
        with open(snap, "w", encoding="utf-8") as f:
            f.write(body)

    if status != "empty" or changed_any or not os.path.exists(STATE):
        json.dump({"checked_at": now.isoformat(), "status": status,
                   "products": products},
                  open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
