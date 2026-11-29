#!/usr/bin/env python3
"""Draw a Victris Arena game as an animated GIF plus one still frame (Pillow only).

The input is the per-tick state JSON written by tools/play-local.mjs, which replays a
game through the simulator's replayRuntime.simulate(..., keepStates). Example:

  node tools/play-local.mjs <arena-sim.mjs> bots/a/strategy.ts bots/b/strategy.ts arena-21 1004 game.json
  python tools/render-replay.py game.json media/match.gif --still media/match-still.png \
      --names IGD-Neon,GPT-6.2-Astra --ember-seat 1
"""
import argparse
import json
from PIL import Image, ImageDraw, ImageFont

BG, GRID, WALL = "#000000", "#2e2a32", "#413c46"
EMBER, WHITE, CYAN, ZONE, TEXT = "#f0572e", "#f3efe9", "#06b6d4", "#ff3d3d", "#b9b2aa"
TILE, PAD, TOP = 28, 26, 44


def load_font(size):
    for name in ("DejaVuSansMono.ttf", "consola.ttf", "cour.ttf", "LiberationMono-Regular.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default(size)


def cell(pos, inset=0):
    x, y = PAD + pos[0] * TILE, TOP + pos[1] * TILE
    return [x + inset, y + inset, x + TILE - 1 - inset, y + TILE - 1 - inset]


def center(pos):
    b = cell(pos)
    return (b[0] + b[2]) // 2, (b[1] + b[3]) // 2


def square(d, c, half, fill):
    d.rectangle([c[0] - half, c[1] - half, c[0] + half - 1, c[1] + half - 1], fill=fill)


def draw_frame(state, ctx, font, note=""):
    n = ctx["n"]
    size = (PAD * 2 + n * TILE, TOP + n * TILE + PAD)
    img = Image.new("RGB", size, BG)
    d = ImageDraw.Draw(img)
    colors = ctx["colors"]
    for i in range(n + 1):  # hairlines
        d.line([PAD, TOP + i * TILE, PAD + n * TILE, TOP + i * TILE], fill=GRID)
        d.line([PAD + i * TILE, TOP, PAD + i * TILE, TOP + n * TILE], fill=GRID)
    for y, row in enumerate(state["map"]["tiles"]):
        for x, ch in enumerate(row):
            if ch != ".":
                d.rectangle(cell((x, y)), fill=WALL)
    for p in state["pickups"]:
        if not p["available"]:
            continue
        c = center(p["pos"])
        if p["kind"] == "health":
            d.rectangle([c[0] - 6, c[1] - 1, c[0] + 5, c[1]], fill=TEXT)
            d.rectangle([c[0] - 1, c[1] - 6, c[0], c[1] + 5], fill=TEXT)
        else:
            d.rectangle([c[0] - 6, c[1] - 6, c[0] + 5, c[1] + 5], outline=TEXT, width=2)
    for a in state["areas"]:  # frostburst fuse: 3x3 outline, filled on its last tick
        r = a["radius"]
        x0, y0 = cell((a["pos"][0] - r, a["pos"][1] - r))[:2]
        x1, y1 = cell((a["pos"][0] + r, a["pos"][1] + r))[2:]
        if state["tick"] + 1 >= a["explodes_tick"]:
            d.rectangle([x0, y0, x1, y1], fill=CYAN)
        else:
            d.rectangle([x0, y0, x1, y1], outline=CYAN, width=2)
            square(d, center(a["pos"]), 3, CYAN)
    z = state["zone"]  # shrinking zone: thin red line around the safe square
    zx0, zy0 = PAD + (z["center"][0] - z["radius"]) * TILE, TOP + (z["center"][1] - z["radius"]) * TILE
    span = (2 * z["radius"] + 1) * TILE
    d.rectangle([zx0, zy0, zx0 + span, zy0 + span], outline=ZONE, width=1)
    for f in state["fighters"]:
        if f["alive"]:
            d.rectangle(cell(f["pos"], 3), fill=colors[f["id"]])
            if f["buffs"].get("power"):  # power pickup active: dark core
                d.rectangle(cell(f["pos"], 10), fill=BG)
            bx, by = cell(f["pos"])[0] + 2, cell(f["pos"])[3] + 1
            w = TILE - 4
            d.rectangle([bx, by, bx + w, by + 2], fill=GRID)
            d.rectangle([bx, by, bx + round(w * max(f["hp"], 0) / ctx["max_hp"]), by + 2], fill=colors[f["id"]])
    for p in state["projectiles"]:
        square(d, center(p["pos"]), 3, colors[p["owner"]])
    label = f"{ctx['names'][1]} VS {ctx['names'][2]} · {ctx['map']} · TICK {state['tick']}{note}".upper()
    d.text((PAD, 14), label, fill=TEXT, font=font)
    return img


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("states", help="state JSON from tools/play-local.mjs")
    ap.add_argument("out", help="output GIF path")
    ap.add_argument("--still", help="output PNG path for one telling frame")
    ap.add_argument("--still-tick", type=int, help="tick for the still (default: the busiest tick, most shots and frostbursts in flight, both fighters healthy)")
    ap.add_argument("--names", default="", help="two display names, seat 1 then seat 2, comma separated")
    ap.add_argument("--ember-seat", type=int, default=1, choices=(1, 2), help="seat drawn in ember; the other is white")
    ap.add_argument("--fps", type=int, default=10)
    args = ap.parse_args()

    data = json.load(open(args.states, encoding="utf-8"))
    states = data["states"]
    names = (args.names.split(",") + ["", ""])[:2]
    names = {1: names[0] or "SEAT 1", 2: names[1] or "SEAT 2"}
    other = 3 - args.ember_seat
    ctx = {"n": states[0]["map"]["width"], "map": data["map"], "names": names,
           "colors": {args.ember_seat: EMBER, other: WHITE},
           "max_hp": states[0]["rules"]["stats"]["max_hp"]}
    font = load_font(13)
    winner = data["result"].get("winner")
    end_note = f" · {names[winner]} WINS" if winner in names else " · DRAW"

    frames = []
    for i, s in enumerate(states):
        frames.append(draw_frame(s, ctx, font, end_note if i == len(states) - 1 else ""))
    durations = [1000 // args.fps] * len(frames)
    durations[-1] = 1800  # hold the result before looping
    pal = frames[0].quantize(colors=16, dither=Image.Dither.NONE)
    quant = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    quant[0].save(args.out, save_all=True, append_images=quant[1:], duration=durations, loop=0, optimize=True)

    if args.still:
        t = args.still_tick
        if t is None:
            busy = [(len(s["projectiles"]) + 2 * len(s["areas"]), i) for i, s in enumerate(states)
                    if i >= 20 and all(f["alive"] and f["hp"] > 30 for f in s["fighters"])]
            t = max(busy)[1] if busy else len(states) // 2
        draw_frame(states[t], ctx, font).save(args.still)
    print(f"{len(frames)} frames -> {args.out}")


if __name__ == "__main__":
    main()
