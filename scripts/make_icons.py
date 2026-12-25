"""Render assets/icon.svg into Penny's icon PNGs.

    uv run --no-project --with playwright python scripts/make_icons.py

- assets/icon.png (1024, transparent corners): the Mac app icon; the build turns it into Penny.icns.
- static/icons/icon-512.png and apple-touch-icon.png (square, no transparency): for phones,
  which round the corners themselves. These crop to the tile and drop its rounded corners and shadow.

It draws in a real browser so the text uses Penny's own Manrope font.
"""
import asyncio
import base64
from pathlib import Path

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[1]
SVG = (ROOT / "assets/icon.svg").read_text()
# Inlined: a page made with set_content may not load local files.
FONT = "data:font/woff2;base64," + base64.b64encode((ROOT / "static/vendor/manrope.woff2").read_bytes()).decode()


def page(full_bleed: bool) -> str:
    svg = SVG
    if full_bleed:
        svg = svg.replace('viewBox="0 0 1024 1024"', 'viewBox="100 100 824 824"')
    css = "#plate { rx: 0; filter: none; }" if full_bleed else ""
    return f"""<!DOCTYPE html><style>
      @font-face {{ font-family: Manrope; font-weight: 200 800; src: url("{FONT}") format("woff2"); }}
      html, body {{ margin: 0; background: transparent; }}
      svg {{ display: block; width: 100vw; height: 100vh; }}
      {css}
    </style>{svg}"""


async def render(browser, html: str, size: int, out: Path, transparent: bool) -> None:
    pg = await browser.new_page(viewport={"width": size, "height": size})
    await pg.set_content(html)
    await pg.evaluate("document.fonts.load('800 100px Manrope')")
    await pg.evaluate("document.fonts.ready")
    await pg.screenshot(path=str(out), omit_background=transparent)
    await pg.close()
    print(f"wrote {out.relative_to(ROOT)}")


async def main() -> None:
    async with async_playwright() as p:
        browser = await p.webkit.launch()
        await render(browser, page(False), 1024, ROOT / "assets/icon.png", transparent=True)
        await render(browser, page(True), 512, ROOT / "static/icons/icon-512.png", transparent=False)
        await render(browser, page(True), 180, ROOT / "static/icons/apple-touch-icon.png", transparent=False)
        await browser.close()


asyncio.run(main())
