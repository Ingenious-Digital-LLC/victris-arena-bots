"""Draw media/ladder.svg: public-ladder rating of each bot version, from the Victris Arena API.

Usage: python tools/ladder-chart.py [out.svg] [--cache ratings.json]
Reads https://victrisarena.com/api/bots/<name> (public, no account needed).
"""
import json
import sys
import time
import urllib.request
from datetime import date

API = "https://victrisarena.com/api"
BOTS = [  # ladder name, colour, stroke width
    ("IGD-Neon", "#f0572e", 3.0),
    ("Opus-5-5", "#f3efe9", 1.6),
    ("Fable-5-2", "#b9b2aa", 1.6),
    ("GPT-Astra-6-2", "#968f88", 1.6),
    ("Sol-6-2", "#6f6870", 1.6),
]
HOUSE = [("house-champion", "Champion"), ("house-mbot", "M-Bot")]


def get(path):
    req = urllib.request.Request(API + path, headers={"User-Agent": "victris-arena-bots/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def fetch():
    data = {"date": date.today().isoformat(), "bots": {}, "house": {}}
    for name, _, _ in BOTS:
        b = get(f"/bots/{name}")
        data["bots"][name] = [(v.get("label") or v.get("version"), v["rating"]) for v in b["versions"]]
        time.sleep(1)
    rows = get("/leaderboard")
    board = {r["name"]: r for r in rows}
    data["ranked"] = len(rows)
    data["standings"] = {
        name: {k: board[name][k] for k in ("version", "rating", "wins", "losses", "draws")}
        for name, _, _ in BOTS
    }
    for slug, label in HOUSE:
        data["house"][label] = board[slug]["rating"]
    return data


def svg(data):
    W, H = 960, 440
    L, R, T, B = 70, 170, 80, 56
    lo, hi = 1400, 2450
    nmax = max(len(v) for v in data["bots"].values())
    x = lambda i: L + i * (W - L - R) / (nmax - 1)
    y = lambda r: T + (hi - r) * (H - T - B) / (hi - lo)
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
        'role="img" aria-label="Ladder rating by bot version">',
        f'<rect width="{W}" height="{H}" fill="#000"/>',
        '<style>text{font-family:ui-monospace,"SF Mono",Consolas,monospace;fill:#b9b2aa;font-size:12px}'
        '.t{font-family:"Archivo Black","Arial Black",Inter,sans-serif;fill:#f3efe9;font-size:20px}</style>',
        f'<text class="t" x="{L}" y="34">Ladder rating by version</text>',
        f'<text x="{L}" y="56">PUBLIC LADDER · VICTRISARENA.COM · {data["date"]}</text>',
    ]
    for r in range(1400, 2500, 200):
        out.append(f'<line x1="{L}" x2="{W - R}" y1="{y(r):.1f}" y2="{y(r):.1f}" stroke="#2e2a32"/>')
        out.append(f'<text x="{L - 10}" y="{y(r) + 4:.1f}" text-anchor="end">{r}</text>')
    for i in range(nmax):
        out.append(f'<text x="{x(i):.1f}" y="{H - B + 24}" text-anchor="middle">V{i + 1}</text>')
    for label, r in data["house"].items():
        out.append(f'<line x1="{L}" x2="{W - R}" y1="{y(r):.1f}" y2="{y(r):.1f}" stroke="#ff3d3d" '
                   'stroke-width="1" stroke-dasharray="2 4"/>')
    house_txt = " · ".join(f"{k.upper()} {v}" for k, v in data["house"].items())
    out.append(f'<text x="{L}" y="{H - 12}" fill="#ff3d3d" style="fill:#ff3d3d">- - HOUSE BOTS: {house_txt}</text>')
    ends = []
    for name, colour, width in BOTS[::-1]:
        pts = data["bots"][name]
        path = " ".join(f"{'M' if i == 0 else 'L'}{x(i):.1f},{y(r):.1f}" for i, (_, r) in enumerate(pts))
        out.append(f'<path d="{path}" fill="none" stroke="{colour}" stroke-width="{width}" stroke-linejoin="miter"/>')
        for i, (_, r) in enumerate(pts):
            out.append(f'<rect x="{x(i) - 3:.1f}" y="{y(r) - 3:.1f}" width="6" height="6" fill="{colour}"/>')
        ends.append([y(pts[-1][1]), x(len(pts) - 1), name, pts[-1][1], colour])
    ends.sort()
    for k in range(1, len(ends)):  # keep end labels 15px apart
        ends[k][0] = max(ends[k][0], ends[k - 1][0] + 15)
    for ly, lx, name, r, colour in ends:
        if lx < W - R - 1:  # leader from a line that ends early to its label
            out.append(f'<path d="M{lx + 6:.1f},{y(r):.1f} L{W - R:.1f},{ly:.1f}" stroke="{colour}" '
                       'stroke-opacity="0.45" stroke-dasharray="1 3" fill="none"/>')
        out.append(f'<text x="{W - R + 10}" y="{ly + 4:.1f}" style="fill:{colour}">{name.upper()} {r}</text>')
    out.append("</svg>")
    return "\n".join(out)


if __name__ == "__main__":
    args = sys.argv[1:]
    cache = args[args.index("--cache") + 1] if "--cache" in args else None
    outfile = next((a for a in args if a.endswith(".svg")), "media/ladder.svg")
    data = json.load(open(cache)) if cache else fetch()
    if cache is None and "--save" in args:
        json.dump(data, open("results/ladder-ratings.json", "w"), indent=1)
    open(outfile, "w", encoding="utf-8").write(svg(data))
    print(outfile)
