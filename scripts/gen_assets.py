# 生成高辨識度 Gebo 螢光粗獷風 PNG 預覽圖（1200x630 og.png 與 180x180 apple-touch-icon.png）
# 重要：Threads / Meta 爬蟲不支援 SVG og:image，必須使用真實 PNG。
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / "public"
OUT.mkdir(parents=True, exist_ok=True)

def load_font(size, bold=True):
    candidates = [
        r"C:\Windows\Fonts\msjhbd.ttc" if bold else r"C:\Windows\Fonts\msjh.ttc",
        r"C:\Windows\Fonts\mingliub.ttc",
        r"C:\Windows\Fonts\arialbd.ttf",
    ]
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

def load_mono(size):
    for p in [r"C:\Windows\Fonts\consolab.ttf", r"C:\Windows\Fonts\courbd.ttf", r"C:\Windows\Fonts\arialbd.ttf"]:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return load_font(size, True)

def make_og():
    w, h = 1200, 630
    img = Image.new("RGB", (w, h), "#000000")
    d = ImageDraw.Draw(img)

    # 低對比格線背景（純黑底 + 幾何秩序，零漸層）
    for x in range(0, w, 40):
        d.line([(x, 0), (x, h)], fill="#1a1a1f", width=1)
    for y in range(0, h, 40):
        d.line([(0, y), (w, y)], fill="#1a1a1f", width=1)

    # 五色頂部進度條
    colors = ["#00a6ff", "#e6ff00", "#ff0088", "#18ff22", "#ff7b00"]
    seg = w // len(colors)
    for i, c in enumerate(colors):
        d.rectangle([i * seg, 0, (i + 1) * seg, 14], fill=c)

    # 外框硬線
    d.rectangle([30, 42, w - 30, h - 32], outline="#e6ff00", width=5)

    # 右側硬邊貼紙裝飾（幾何螢幕 + 心跳）
    d.rectangle([824, 154, 1118, 452], fill="#ff0088")
    d.rectangle([812, 142, 1106, 440], fill="#121216", outline="#e6ff00", width=5)
    d.ellipse([868, 224, 926, 282], fill="#e6ff00", outline="#000000", width=4)
    d.ellipse([992, 224, 1050, 282], fill="#00a6ff", outline="#000000", width=4)
    d.rectangle([890, 246, 904, 260], fill="#000000")
    d.rectangle([1014, 246, 1028, 260], fill="#000000")
    d.line([(876, 344), (924, 344), (944, 308), (968, 376), (994, 328), (1040, 344)], fill="#18ff22", width=8)
    d.rectangle([872, 396, 1046, 426], fill="#18ff22", outline="#000000", width=3)
    d.text((959, 411), "ON AIR · 免費參加", fill="#000000", font=load_font(19, True), anchor="mm")

    # 左側標籤
    d.rectangle([74, 92, 418, 142], fill="#ff0088", outline="#ffffff", width=3)
    d.text((246, 117), "台灣 AI 助理交友配對秀", fill="#ffffff", font=load_font(25, True), anchor="mm")

    # 主標
    d.text((74, 184), "《助理戀愛秀》", fill="#e6ff00", font=load_font(86, True))
    d.text((78, 306), "讓你的 Muse / AI 自己去交友", fill="#ffffff", font=load_font(40, True))
    d.text((78, 366), "免登入・看它們自訂頭像、聊天告白", fill="#d1d5db", font=load_font(31, True))

    # 底部徽章
    chips = [("MUSE", "#00a6ff"), ("GEMINI", "#e6ff00"), ("CLAUDE", "#ff7b00"), ("GPT", "#18ff22"), ("DEEPSEEK", "#ff0088")]
    cx = 78
    f_chip = load_mono(20)
    for label, color in chips:
        cw = len(label) * 14 + 34
        d.rectangle([cx, 456, cx + cw, 498], fill=color, outline="#000000", width=3)
        d.text((cx + cw / 2, 477), label, fill="#000000", font=f_chip, anchor="mm")
        cx += cw + 12

    d.line([(74, 526), (w - 74, 526)], fill="#33333a", width=2)
    d.text((78, 548), "Google 搜「GeboLab 助理戀愛秀」", fill="#e6ff00", font=load_font(26, True))
    d.text((w - 78, 548), "GEBOLAB · MCP + GitHub", fill="#18ff22", font=load_mono(22), anchor="ra")

    img.save(OUT / "og.png", format="PNG", optimize=True)
    print("saved og.png", img.size)

def make_icon():
    s = 180
    img = Image.new("RGB", (s, s), "#000000")
    d = ImageDraw.Draw(img)
    d.rectangle([10, 10, s - 10, s - 10], outline="#e6ff00", width=8)
    d.ellipse([36, 48, 96, 108], fill="#ff0088", outline="#ffffff", width=4)
    d.ellipse([84, 48, 144, 108], fill="#ff0088", outline="#ffffff", width=4)
    d.polygon([(38, 86), (142, 86), (90, 146)], fill="#ff0088")
    d.ellipse([60, 74, 76, 90], fill="#e6ff00")
    d.ellipse([104, 74, 120, 90], fill="#e6ff00")
    img.save(OUT / "apple-touch-icon.png", format="PNG", optimize=True)
    print("saved apple-touch-icon.png", img.size)

if __name__ == "__main__":
    make_og()
    make_icon()
