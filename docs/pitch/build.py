#!/usr/bin/env python3
"""Build canon-pitch.pdf from pitch.md.

One slide per section of pitch.md separated by a line with three dashes.
Markdown -> HTML (python-markdown) -> PDF with headless Chrome/Chromium, 16:9
pages (13.333 x 7.5 in). Colours follow the app's default theme (Ouroboros,
app/src/themes/ouroboros.css); fonts are the app's Hubot Sans (titles) and Kode Mono
from app/node_modules when present; body text in Inter (slashless zeros), with system
fonts as fallback.

    python3 docs/pitch/build.py            # writes docs/pitch/canon-pitch.pdf
    python3 docs/pitch/build.py --png DIR  # also renders each page to DIR/page-N.png (needs pdftoppm)

Needs: python3 with `markdown`, and google-chrome, chromium or chromium-browser.
"""

from __future__ import annotations

import html
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import markdown

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SRC = HERE / "pitch.md"
OUT = HERE / "canon-pitch.pdf"
FONTS = ROOT / "app" / "node_modules" / "@fontsource-variable"


def font_faces() -> str:
    faces = []
    for family, pkg, stem in (
        ("Hubot Sans", "hubot-sans", "hubot-sans-latin-wght-normal.woff2"),
        ("Hubot Sans", "hubot-sans", "hubot-sans-latin-ext-wght-normal.woff2"),
        ("Kode Mono", "kode-mono", "kode-mono-latin-wght-normal.woff2"),
    ):
        f = FONTS / pkg / "files" / stem
        if f.exists():
            faces.append(
                f'@font-face{{font-family:"{family}";src:url("{f.as_uri()}") format("woff2");'
                "font-weight:200 900;font-style:normal;}"
            )
    return "\n".join(faces)


CSS = """
@page { size: 13.333in 7.5in; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "Inter", "Hubot Sans", "DejaVu Sans", sans-serif;
  color: #e8eefc; background: #060a13;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}
.slide {
  width: 13.333in; height: 7.5in; position: relative; overflow: hidden;
  page-break-after: always; break-after: page;
  padding: 0.62in 0.8in 0.7in 0.8in;
  background:
    radial-gradient(900px 500px at 100% 0%, rgba(139,124,255,0.16), transparent 60%),
    radial-gradient(700px 400px at 0% 100%, rgba(92,242,196,0.10), transparent 60%),
    #060a13;
}
.slide:last-child { page-break-after: auto; break-after: auto; }
.slide::before {
  content: ""; position: absolute; left: 0.8in; top: 0.42in; width: 0.6in; height: 4px;
  border-radius: 2px; background: linear-gradient(90deg, #5cf2c4, #8b7cff);
}
h1, h2, .step b, .foot { font-family: "Hubot Sans", "Inter", sans-serif; }
h1 {
  font-size: 34pt; font-weight: 750; font-stretch: 112%; letter-spacing: -0.01em;
  margin: 0.08in 0 0.24in 0; line-height: 1.1; color: #ffffff;
}
h2 { font-size: 24pt; font-weight: 500; color: #5cf2c4; margin: 0 0 0.3in 0; }
p, li, td, th { font-size: 20pt; line-height: 1.32; }
ul { margin: 0; padding-left: 0; list-style: none; }
li { position: relative; padding-left: 0.32in; margin: 0 0 0.11in 0; }
li::before {
  content: ""; position: absolute; left: 0.04in; top: 0.13in; width: 0.11in; height: 0.11in;
  border-radius: 50%; background: #5cf2c4; box-shadow: 0 0 10px rgba(92,242,196,0.6);
}
strong { color: #5cf2c4; font-weight: 700; }
code {
  font-family: "Kode Mono", "DejaVu Sans Mono", monospace; font-size: 0.8em;
  background: rgba(28,38,62,0.8); border: 1px solid rgba(139,124,255,0.3);
  border-radius: 6px; padding: 0.02in 0.07in; color: #e8eefc; overflow-wrap: anywhere;
}
p { margin: 0 0 0.14in 0; }
p.note { font-size: 14pt; color: #8592b3; margin-top: 0.16in; }
p.note strong { color: #8592b3; }
table { border-collapse: collapse; width: 100%; margin: 0.04in 0 0.06in 0; }
th, td { padding: 0.07in 0.14in; text-align: right; border-bottom: 1px solid rgba(133,146,179,0.25); }
th { color: #8592b3; font-weight: 600; font-size: 18pt; }
td:first-child, th:first-child { text-align: left; }
tr:last-child td { border-bottom: none; border-top: 2px solid rgba(92,242,196,0.5); }
.flow { display: flex; gap: 0.16in; margin: 0.06in 0 0.34in 0; }
.step {
  flex: 1; background: rgba(18,26,44,0.85); border: 1px solid rgba(139,124,255,0.35);
  border-radius: 16px; padding: 0.18in 0.2in; position: relative;
}
.step b { display: block; font-size: 22pt; color: #5cf2c4; margin-bottom: 0.06in; font-stretch: 112%; }
.step span { font-size: 16pt; line-height: 1.3; color: #e8eefc; display: block; }
.step i { font-style: normal; font-family: "Kode Mono", monospace; color: #8b7cff; font-size: 13pt; }
.stats { display: flex; gap: 0.16in; margin: 0.02in 0 0.3in 0; }
.stat {
  flex: 1; background: rgba(18,26,44,0.85); border: 1px solid rgba(139,124,255,0.35);
  border-radius: 16px; padding: 0.16in 0.2in 0.18in 0.2in;
}
.stat b {
  display: block; font-family: "Hubot Sans", "Inter", sans-serif; font-size: 36pt;
  font-weight: 750; font-stretch: 112%; color: #5cf2c4; line-height: 1.05; margin-bottom: 0.06in;
}
.stat b small { font-size: 0.5em; font-weight: 600; color: #8592b3; }
.stat b { white-space: nowrap; }
.stat span { font-size: 14.5pt; line-height: 1.28; color: #c9d3ee; display: block; }
.fig { margin: 0.02in 0 0.14in 0; }
.fig svg { display: block; width: 100%; height: auto; }
.foot {
  position: absolute; left: 0.8in; right: 0.8in; bottom: 0.3in; display: flex;
  justify-content: space-between; font-size: 11pt; color: #8592b3; letter-spacing: 0.08em;
}
.title { display: flex; flex-direction: column; justify-content: center; }
.title h1 { font-size: 80pt; margin-bottom: 0.12in; }
.title h2 { font-size: 32pt; }
.title p { font-size: 20pt; color: #c9d3ee; }
.title p.note { font-size: 15pt; }
"""

FENCE = re.compile(r"```(flow|stats|figure)[ \t]*([\w-]*)\n(.*?)```", re.S)
FIG = HERE / "fig"
TOP = re.compile(r"(<(p|ul|ol|table|h1|h2|div)\b[^>]*>.*?</\2>)", re.S)


def flow_html(body: str) -> str:
    steps = []
    for n, line in enumerate(l for l in body.strip().splitlines() if l.strip()):
        name, _, text = line.partition("|")
        steps.append(
            f'<div class="step"><i>0{n + 1}</i><b>{html.escape(name.strip())}</b>'
            f"<span>{html.escape(text.strip())}</span></div>"
        )
    return '<div class="flow">' + "".join(steps) + "</div>"


def stats_html(body: str) -> str:
    tiles = []
    for line in (l for l in body.strip().splitlines() if l.strip()):
        value, _, text = line.partition("|")
        value = html.escape(value.strip())
        value = re.sub(r"^(US\$) ", r"<small>\1</small> ", value)
        tiles.append(
            f'<div class="stat"><b>{value}</b>'
            f"<span>{html.escape(text.strip())}</span></div>"
        )
    return '<div class="stats">' + "".join(tiles) + "</div>"


def figure_html(name: str) -> str:
    svg = (FIG / f"{name}.svg").read_text(encoding="utf-8")
    return '<div class="fig">' + svg + "</div>"


def slide_html(src: str) -> tuple[str, bool]:
    flows: list[str] = []

    def keep(m: re.Match) -> str:
        kind, arg, body = m.group(1), m.group(2), m.group(3)
        if kind == "flow":
            flows.append(flow_html(body))
        elif kind == "stats":
            flows.append(stats_html(body))
        else:
            flows.append(figure_html(arg))
        return f"\n\nFLOWPLACEHOLDER{len(flows) - 1}\n\n"

    src = FENCE.sub(keep, src)
    body = markdown.markdown(src, extensions=["tables"])
    # Paragraphs after the slide's main list, table or flow are notes (sources, caveats).
    out, seen_main = [], False
    for m in TOP.finditer(body):
        block, tag = m.group(1), m.group(2)
        flow = re.fullmatch(r"<p>FLOWPLACEHOLDER(\d+)</p>", block)
        if flow:
            block = flows[int(flow.group(1))]
        elif tag == "p" and seen_main:
            block = block.replace("<p>", '<p class="note">', 1)
        if tag in ("ul", "ol", "table") or flow:
            seen_main = True
        out.append(block)
    is_title = "<h2>" in body and "<ul>" not in body and "<table>" not in body
    if is_title:  # title slide: the last two paragraphs are small print
        ps = [i for i, b in enumerate(out) if b.startswith("<p>")]
        for i in ps[1:]:
            out[i] = out[i].replace("<p>", '<p class="note">', 1)
    return "\n".join(out), is_title


def build_html() -> str:
    text = re.sub(r"<!--.*?-->", "", SRC.read_text(encoding="utf-8"), flags=re.S)
    parts = [p.strip() for p in re.split(r"^---\s*$", text, flags=re.M) if p.strip()]
    slides = []
    for n, part in enumerate(parts, 1):
        inner, is_title = slide_html(part)
        cls = "slide title" if is_title else "slide"
        foot = (
            f'<div class="foot"><span>CANON · TOKENIZED FINANCIAL LEASING ON CARDANO</span>'
            f"<span>{n} / {len(parts)}</span></div>"
        )
        slides.append(f'<section class="{cls}">{inner}{foot}</section>')
    return (
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Canon pitch</title>'
        f"<style>{font_faces()}\n{CSS}</style></head><body>" + "\n".join(slides) + "</body></html>"
    )


def chrome() -> str:
    for name in ("google-chrome", "chromium", "chromium-browser", "google-chrome-stable"):
        p = shutil.which(name)
        if p:
            return p
    sys.exit("build.py: no Chrome or Chromium found on PATH")


def main() -> None:
    png_dir = None
    if "--png" in sys.argv:
        png_dir = Path(sys.argv[sys.argv.index("--png") + 1])
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(tmp) / "pitch.html"
        page.write_text(build_html(), encoding="utf-8")
        subprocess.run(
            [
                chrome(), "--headless=new", "--no-sandbox", "--disable-gpu",
                "--allow-file-access-from-files", "--no-pdf-header-footer",
                "--run-all-compositor-stages-before-draw", "--virtual-time-budget=4000",
                f"--print-to-pdf={OUT}", page.as_uri(),
            ],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    print(f"wrote {OUT.relative_to(ROOT)}")
    if png_dir:
        png_dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(["pdftoppm", "-png", "-r", "60", str(OUT), str(png_dir / "page")], check=True)
        print(f"pages rendered to {png_dir}")


if __name__ == "__main__":
    main()
