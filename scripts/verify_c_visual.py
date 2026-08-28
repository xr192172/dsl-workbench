"""阶段 C · 视觉打磨聚焦验证：高亮斜刷纹理 / 便签微旋转+折角 / 圈注红虚线
依赖：design-canvas serve 8123 + dsl-workbench dev 5173 均在运行（真实后端）。
产出：c_visual_highlight.png（高亮斜刷放大）、c_visual_all.png（五件套全景）
"""
from playwright.sync_api import sync_playwright
import time

URL = "http://localhost:5173/"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)

    assert page.evaluate("() => !!window.__dslwNotes"), "缺批注钩子"
    page.click("#note-toggle")
    page.wait_for_timeout(300)
    rect = page.evaluate("""() => {
      const r = document.querySelector('#annotations').getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }""")

    def draw(pts):
        page.mouse.move(pts[0][0], pts[0][1])
        page.mouse.down()
        for pp in pts[1:]:
            page.mouse.move(pp[0], pp[1], steps=2)
        page.mouse.up()

    cx, cy = rect["x"] + rect["w"] / 2, rect["y"] + rect["h"] / 2

    # 1 · 高亮：长直线笔迹（充分展示斜纹）
    page.click('.dslw-note-tool[data-tool="highlight"]')
    page.wait_for_timeout(150)
    draw([(cx - 220, cy), (cx - 110, cy), (cx, cy), (cx + 110, cy), (cx + 220, cy)])
    page.wait_for_timeout(250)

    # 放大截图高亮笔迹区域（clip 其 client bbox，加 40px 内边距）
    hl = page.evaluate("""() => {
      const el = document.querySelector('.note-highlight');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }""")
    pad = 40
    clip = {
        "x": hl["x"] - pad, "y": hl["y"] - pad,
        "width": hl["w"] + pad * 2, "height": hl["h"] + pad * 2,
    }
    page.screenshot(path="c_visual_highlight.png", clip=clip)

    # 2 · 圈注：拖拽中心→边缘
    page.click('.dslw-note-tool[data-tool="oval"]')
    page.wait_for_timeout(150)
    draw([(cx - 60, cy + 90), (cx + 80, cy + 180)])
    page.wait_for_timeout(200)

    # 3 · 便签：带文字
    page.click('.dslw-note-tool[data-tool="sticky"]')
    page.wait_for_timeout(150)
    page.mouse.click(rect["x"] + 130, rect["y"] + 120)
    page.wait_for_timeout(200)
    page.locator("textarea.dslw-note-editor").fill("视觉打磨便签")
    page.locator("textarea.dslw-note-editor").press("Tab")
    page.wait_for_timeout(250)

    # 4 · 箭头
    page.click('.dslw-note-tool[data-tool="arrow"]')
    page.wait_for_timeout(150)
    draw([(cx - 120, cy + 260), (cx + 120, cy + 280)])
    page.wait_for_timeout(200)

    page.screenshot(path="c_visual_all.png", full_page=False)
    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
    print("VISUAL SHOT DONE")
