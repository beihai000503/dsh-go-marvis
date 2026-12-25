"""生成「鍾靈軟體設計局」字标（转曲，繁体）＋飞机标，输出紧凑 viewBox 的 SVG。

输出：docs/logo-zhongling-tc.svg（横版）
字体：Microsoft JhengHei Bold（随 Windows 提供，转曲后为图形路径）
"""
import json
from fontTools.ttLib import TTCollection
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.boundsPen import BoundsPen
from svgpathtools import parse_path

FONT = r"C:\Windows\Fonts\msjhbd.ttc"
TEXT = "\u937e\u9748\u8edf\u9ad4\u8a2d\u8a08\u5c40"  # 鍾靈軟體設計局
SIZE = 180.0
LS = 12.0
BASE = 220.0
SKEW_DEG = -8.0
GAP = 64.0
PAD = 10.0
COLOR = "#000095"
AIR_SCALE = 0.60

AIRCRAFT = [
    "M1993.81,125.98L2030.44,2c.44-1.59-1.56-2.7-2.68-1.49l-116.44,125.47h-508.7"
    "c-2.05,0-2.14,3.12-.09,3.15l497.33,10.89,31.34,.69,30.04,.66,1.87-15.39h-37.3"
    "l62.81-57.22-10.92,57.22-15.98,83.73-21.06,110.45c-.38,1.98,2.53,2.66,3.07,.71"
    "l28.64-116.39,158.68-75.51c1.5-.74,.98-2.99-.69-2.99h-136.54Z"
    "m-4.37,16.01l59.05,1.29-70.92,42.12,11.86-43.41Z",
    "M1903.51,147.78l-10.01-.34-58.63,59.85c-1.38,1.46,.69,3.6,2.19,2.26l66.44-61.78Z",
    "M1952.78,213.74l1.78-15.69-136.8,80.24c-1.73,1.04-.3,3.66,1.51,2.77l133.51-67.33Z",
]

# ── 文字转路径 ──
font = TTCollection(FONT, lazy=True).fonts[0]
cmap = font.getBestCmap()
gs = font.getGlyphSet()
em = font["head"].unitsPerEm
hmtx = font["hmtx"]
s = SIZE / em
import math
tan_skew = math.tan(math.radians(SKEW_DEG))


def skew(x, y):
    return x + tan_skew * (y - BASE), y


x = 0.0
glyphs = []
tx0 = ty0 = 1e18
tx1 = ty1 = -1e18
for ch in TEXT:
    gname = cmap[ord(ch)]
    pen = SVGPathPen(gs)
    gs[gname].draw(pen)
    d = pen.getCommands()
    if d:
        glyphs.append((x, d))
        bp = BoundsPen(gs)
        gs[gname].draw(bp)
        if bp.bounds:
            bx0, by0, bx1, by1 = bp.bounds
            # 字体坐标 y 向上；SVG 里 y = BASE - y_font*s
            for cx, cy in ((bx0, by1), (bx1, by0), (bx0, by0), (bx1, by1)):
                px, py = skew(x + cx * s, BASE - cy * s)
                tx0 = min(tx0, px); tx1 = max(tx1, px)
                ty0 = min(ty0, py); ty1 = max(ty1, py)
    x += hmtx[gname][0] * s + LS

text_paths = "\n".join(
    f'    <path d="{d}" transform="translate({px:.3f},{BASE}) scale({s:.6f},{-s:.6f})"/>'
    for px, d in glyphs
)
text_right = x - LS

# ── 飞机标包围盒（原坐标，稍后平移） ──
ax0 = ay0 = 1e18
ax1 = ay1 = -1e18
for d in AIRCRAFT:
    p = parse_path(d)
    x0, x1, y0, y1 = p.bbox()
    ax0 = min(ax0, x0); ax1 = max(ax1, x1)
    ay0 = min(ay0, y0); ay1 = max(ay1, y1)

# 平滑倾斜后的文字右边界近似
skew_text_right = skew(text_right, ty0)[0]
dx = skew_text_right + GAP - ax0 * AIR_SCALE
dy = (ty0 + ty1) / 2 - (ay0 + ay1) / 2 * AIR_SCALE

# ── 总包围盒 ──
ux0 = tx0
ux1 = max(skew_text_right, ax1 * AIR_SCALE + dx)
uy0 = min(ty0, ay0 * AIR_SCALE + dy)
uy1 = max(ty1, ay1 * AIR_SCALE + dy)
vw = ux1 - ux0 + PAD * 2
vh = uy1 - uy0 + PAD * 2

svg = f"""<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="{ux0 - PAD:.2f} {uy0 - PAD:.2f} {vw:.2f} {vh:.2f}" width="{vw:.0f}" height="{vh:.0f}">
  <title>鍾靈軟體設計局</title>
  <desc>文字已轉為路徑（Microsoft JhengHei Bold，斜切 {SKEW_DEG}°）</desc>
  <g fill="{COLOR}" transform="translate(0,{BASE}) skewX({SKEW_DEG}) translate(0,{-BASE})">
{text_paths}
  </g>
  <g transform="translate({dx:.2f},{dy:.2f}) scale({AIR_SCALE})" fill="{COLOR}" stroke="{COLOR}" stroke-width="{1.6 / AIR_SCALE:.2f}" stroke-linejoin="round">
    <path d="{AIRCRAFT[0]}"/>
    <path d="{AIRCRAFT[1]}"/>
    <path d="{AIRCRAFT[2]}"/>
  </g>
</svg>
"""

with open("docs/logo-zhongling-tc.svg", "w", encoding="utf-8") as fh:
    fh.write(svg)

print(json.dumps({
    "text_right": round(text_right, 1),
    "text_bbox": [round(v, 1) for v in (tx0, ty0, tx1, ty1)],
    "air_bbox": [round(v, 1) for v in (ax0, ay0, ax1, ay1)],
    "air_offset": [round(dx, 1), round(dy, 1)],
    "viewBox": [round(ux0 - PAD, 1), round(uy0 - PAD, 1), round(vw, 1), round(vh, 1)],
    "bytes": len(svg.encode("utf-8")),
}, ensure_ascii=False))
