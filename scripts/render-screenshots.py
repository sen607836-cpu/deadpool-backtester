#!/usr/bin/env python3
"""Render the DeadPool dashboard screenshots from out/report.json.

The VM has no headless browser, so these PNGs are drawn with Pillow from the
same machine-readable report the HTML dashboard is built from
(`npm run report --json` / `npm run screenshots`). They show the same numbers
as out/report.html — headline bias, equity curves, risk panel, paper log —
and are labelled synthetic wherever the underlying data is synthetic.

Requires: pip install pillow. Fonts: system DejaVu (present on this VM).
Output: docs/screenshot-bias.png, docs/screenshot-risk.png,
docs/screenshot-paper.png (1200 px wide).
"""

import json
import textwrap
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "out"
DOCS = ROOT / "docs"

W = 1200
PAD = 48
RED = (229, 72, 77)      # full universe (dead pools included)
GREEN = (48, 164, 108)   # survivors only (naive)
INK = (26, 29, 33)
MUTED = (102, 102, 102)
LINE = (221, 221, 221)
HEADLINE_BG = (255, 244, 229)
HEADLINE_BORDER = (240, 179, 94)
ROW_ALT = (248, 248, 248)
VETO = (229, 72, 77)
CAP = (217, 130, 11)
PASS = (48, 164, 108)

FONT_DIR = Path("/usr/share/fonts/truetype/dejavu")


def font(name, size):
    return ImageFont.truetype(str(FONT_DIR / name), size)


F_TITLE = font("DejaVuSans-Bold.ttf", 34)
F_H2 = font("DejaVuSans-Bold.ttf", 26)
F_BODY = font("DejaVuSans.ttf", 22)
F_SMALL = font("DejaVuSans.ttf", 18)
F_MONO = font("DejaVuSansMono.ttf", 20)
F_MONO_SMALL = font("DejaVuSansMono.ttf", 17)


def pct(x):
    return f"{'+' if x >= 0 else ''}{x * 100:.1f}%"


def usd(x):
    return f"${x:,.0f}"


def draw_wrapped(d, x, y, text, f, max_w, fill=INK, line_h=None):
    """Draw text wrapped to max_w; return the y after the last line."""
    lh = line_h or int(f.size * 1.35)
    lines = []
    for para in text.split("\n"):
        lines += textwrap.wrap(para, width=max(10, int(max_w / (f.size * 0.55)))) or [""]
    for line in lines:
        d.text((x, y), line, font=f, fill=fill)
        y += lh
    return y


def table(d, x, y, w, headers, rows, col_w, row_h=34, header_h=40):
    """Simple table; rows are lists of (text, fill, font). Returns bottom y."""
    d.rectangle([x, y, x + w, y + header_h], fill=(238, 238, 238))
    cx = x
    for h, cw in zip(headers, col_w):
        d.text((cx + 10, y + 8), h, font=F_BODY, fill=INK)
        cx += cw
    y += header_h
    for i, row in enumerate(rows):
        if i % 2 == 1:
            d.rectangle([x, y, x + w, y + row_h], fill=ROW_ALT)
        cx = x
        for (text, fill, f), cw in zip(row, col_w):
            d.text((cx + 10, y + 5), str(text)[:90], font=f, fill=fill)
            cx += cw
        y += row_h
    d.line([(x, y), (x + w, y)], fill=LINE, width=1)
    return y


def footer(d, y, data, label):
    d.line([(PAD, y), (W - PAD, y)], fill=LINE, width=1)
    y += 12
    synth = "SYNTHETIC fixture data" if data["mode"] == "fixture" else "Live CoinGecko data"
    d.text((PAD, y), f"{synth} — not real market performance. Market data by CoinGecko. Generated {data['generatedAt'][:10]} · {label}",
           font=F_SMALL, fill=MUTED)
    return y + 30


def shot_bias(data):
    full, surv = data["full"], data["survivors"]
    img = Image.new("RGB", (W, 1080), "white")
    d = ImageDraw.Draw(img)
    y = PAD
    d.text((PAD, y), "DeadPool — Survivorship Bias Report", font=F_TITLE, fill=INK)
    y += 52
    d.text((PAD, y), "Same strategy, same dates, same fees + slippage. Only the pool list differs.",
           font=F_BODY, fill=MUTED)
    y += 44
    # Headline box
    box_h = 118
    d.rounded_rectangle([PAD, y, W - PAD, y + box_h], radius=10,
                        fill=HEADLINE_BG, outline=HEADLINE_BORDER, width=2)
    hy = y + 16
    hy = draw_wrapped(d, PAD + 20, hy,
                      f"Headline: the naive (survivors-only) backtest overstates this strategy's",
                      F_BODY, W - 2 * PAD - 40)
    hy = draw_wrapped(d, PAD + 20, hy,
                      f"return by {data['returnInflation'] * 100:.1f} percentage points and hides "
                      f"{data['drawdownHidden'] * 100:.1f} points of drawdown.",
                      F_BODY, W - 2 * PAD - 40)
    d.text((PAD + 20, hy + 2),
           f"Universe: {data['universe']['size']} pools, "
           f"{data['universe']['size'] - data['universe']['survivors']} dead "
           f"(death rate {data['universe']['deathRate'] * 100:.0f}%)",
           font=F_SMALL, fill=MUTED)
    y += box_h + 30
    # Equity curves
    d.text((PAD, y), "Equity curves", font=F_H2, fill=INK)
    y += 38
    ch, cw = 260, W - 2 * PAD
    d.rectangle([PAD, y, PAD + cw, y + ch], outline=LINE, width=1)
    curves = [("full", full["equityCurve"], RED), ("survivors", surv["equityCurve"], GREEN)]
    all_eq = [p["equity"] for _, c, _ in curves for p in c]
    lo, hi = min(all_eq) * 0.95, max(all_eq) * 1.05
    t0 = min(p["t"] for _, c, _ in curves for p in c)
    t1 = max(p["t"] for _, c, _ in curves for p in c)
    for _, curve, color in curves:
        pts = []
        for p in curve:
            px = PAD + 8 + (p["t"] - t0) / max(t1 - t0, 1) * (cw - 16)
            py = y + ch - 8 - (p["equity"] - lo) / max(hi - lo, 1) * (ch - 16)
            pts.append((px, py))
        d.line(pts, fill=color, width=3)
    d.text((PAD, y + ch + 10), datetime.fromtimestamp(t0, tz=timezone.utc).strftime("%Y-%m-%d"),
           font=F_SMALL, fill=MUTED)
    d.text((PAD + cw - 110, y + ch + 10), datetime.fromtimestamp(t1, tz=timezone.utc).strftime("%Y-%m-%d"),
           font=F_SMALL, fill=MUTED)
    d.rectangle([PAD + 320, y + ch + 8, PAD + 336, y + ch + 24], fill=RED)
    d.text((PAD + 342, y + ch + 8), "Full universe", font=F_SMALL, fill=INK)
    d.rectangle([PAD + 520, y + ch + 8, PAD + 536, y + ch + 24], fill=GREEN)
    d.text((PAD + 542, y + ch + 8), "Survivors only", font=F_SMALL, fill=INK)
    y += ch + 48
    # Metrics table
    d.text((PAD, y), "Metrics", font=F_H2, fill=INK)
    y += 38
    rows = [
        ("Net return", pct(full["totalReturn"]), pct(surv["totalReturn"])),
        ("Final equity", usd(full["finalEquity"]), usd(surv["finalEquity"])),
        ("Max drawdown", f"-{full['maxDrawdown'] * 100:.1f}%", f"-{surv['maxDrawdown'] * 100:.1f}%"),
        ("Sharpe (ann.)", f"{full['sharpe']:.2f}", f"{surv['sharpe']:.2f}"),
        ("Win rate", f"{full['winRate'] * 100:.0f}%", f"{surv['winRate'] * 100:.0f}%"),
        ("Trades", str(full["tradeCount"]), str(surv["tradeCount"])),
        ("Fees + slippage", usd(full["totalFeesUsd"] + full["totalSlippageUsd"]),
         usd(surv["totalFeesUsd"] + surv["totalSlippageUsd"])),
    ]
    y = table(d, PAD, y, W - 2 * PAD, ["Metric", "Full universe", "Survivors only"],
              [[(a, INK, F_BODY), (b, INK, F_MONO), (c, INK, F_MONO)] for a, b, c in rows],
              [380, 362, 362])
    y += 16
    footer(d, y, data, "screenshot-bias")
    img.save(DOCS / "screenshot-bias.png")
    print("wrote docs/screenshot-bias.png")


def shot_risk(data):
    # Pre-compute row heights so the canvas fits all 10 pools + footer.
    colors = {"veto": VETO, "cap": CAP, "pass": PASS}
    prepared = []
    for v in data["risk"]:
        reasons = " · ".join(v["reasons"]) if v["reasons"] else "no flags"
        wrapped = textwrap.wrap(reasons, width=78) or [""]
        prepared.append((v, wrapped, max(34, len(wrapped) * 26 + 8)))
    content_h = 48 + 52 + 44 + 40 + sum(rh for _, _, rh in prepared) + 16 + 42
    img = Image.new("RGB", (W, content_h + 16), "white")
    d = ImageDraw.Draw(img)
    y = PAD
    d.text((PAD, y), "DeadPool — Risk panel (latest state)", font=F_TITLE, fill=INK)
    y += 52
    d.text((PAD, y), "Hard vetoes block the trade in backtest and paper modes alike; "
                     "warnings are surfaced, not blocking.",
           font=F_BODY, fill=MUTED)
    y += 44
    d.rectangle([PAD, y, W - PAD, y + 40], fill=(238, 238, 238))
    d.text((PAD + 10, y + 8), "Pool", font=F_BODY, fill=INK)
    d.text((PAD + 210, y + 8), "Verdict", font=F_BODY, fill=INK)
    d.text((PAD + 330, y + 8), "Reasons", font=F_BODY, fill=INK)
    y += 40
    for i, (v, wrapped, rh) in enumerate(prepared):
        if i % 2 == 1:
            d.rectangle([PAD, y, W - PAD, y + rh], fill=ROW_ALT)
        d.text((PAD + 10, y + 6), v["pool"], font=F_BODY, fill=INK)
        d.text((PAD + 210, y + 6), v["decision"].upper(), font=F_BODY, fill=colors[v["decision"]])
        yy = y + 6
        for line in wrapped:
            d.text((PAD + 330, yy), line, font=F_SMALL, fill=INK)
            yy += 26
        y += rh
    d.line([(PAD, y), (W - PAD, y)], fill=LINE, width=1)
    y += 16
    footer(d, y, data, "screenshot-risk")
    img.save(DOCS / "screenshot-risk.png")
    print("wrote docs/screenshot-risk.png")


def shot_paper(data):
    entries = data["paper"]
    prepared = []
    for e in entries:
        detail = e["detail"]
        if e.get("signal"):
            detail += f"  [signal {e['signal']['score']:.3f}]"
        wrapped = textwrap.wrap(detail, width=82) or [""]
        prepared.append((e, wrapped, max(34, len(wrapped) * 26 + 8)))
    content_h = 48 + 52 + 44 + 40 + sum(rh for _, _, rh in prepared) + 16 + 42
    img = Image.new("RGB", (W, content_h + 16), "white")
    d = ImageDraw.Draw(img)
    y = PAD
    d.text((PAD, y), "DeadPool — Paper-trading agent, latest decisions", font=F_TITLE, fill=INK)
    y += 52
    mode = data["mode"]
    d.text((PAD, y), f"Mode: {mode} ({'synthetic fixture data' if mode == 'fixture' else 'live CoinGecko data'}) · "
                     f"append-only log, hash chain verified (npm run verify).",
           font=F_BODY, fill=MUTED)
    y += 44
    d.rectangle([PAD, y, W - PAD, y + 40], fill=(238, 238, 238))
    d.text((PAD + 10, y + 8), "Date", font=F_BODY, fill=INK)
    d.text((PAD + 160, y + 8), "Kind", font=F_BODY, fill=INK)
    d.text((PAD + 280, y + 8), "Detail", font=F_BODY, fill=INK)
    y += 40
    for i, (e, wrapped, rh) in enumerate(prepared):
        date = datetime.fromtimestamp(e["ts"], tz=timezone.utc).strftime("%Y-%m-%d")
        if i % 2 == 1:
            d.rectangle([PAD, y, W - PAD, y + rh], fill=ROW_ALT)
        d.text((PAD + 10, y + 6), date, font=F_MONO_SMALL, fill=INK)
        kind_color = {"buy": PASS, "sell": INK, "veto": VETO, "cap": CAP}.get(e["kind"], MUTED)
        d.text((PAD + 160, y + 6), e["kind"].upper(), font=F_BODY, fill=kind_color)
        yy = y + 6
        for line in wrapped:
            d.text((PAD + 280, yy), line, font=F_SMALL, fill=INK)
            yy += 26
        y += rh
    d.line([(PAD, y), (W - PAD, y)], fill=LINE, width=1)
    y += 16
    footer(d, y, data, "screenshot-paper")
    img.save(DOCS / "screenshot-paper.png")
    print("wrote docs/screenshot-paper.png")


def main():
    data = json.loads((OUT / "report.json").read_text())
    DOCS.mkdir(exist_ok=True)
    shot_bias(data)
    shot_risk(data)
    shot_paper(data)


if __name__ == "__main__":
    main()
