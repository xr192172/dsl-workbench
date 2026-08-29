"""验收批注：马克笔已并入便签（无独立马克笔工具），拖拽便签=圈+标签一套"""
from playwright.sync_api import sync_playwright
import json

OUT = []
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1500, "height": 900})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1200)

    # 工具列表：不应有独立马克笔
    page.wait_for_selector(".dslw-note-tool", timeout=4000)
    tools = page.locator(".dslw-note-tool").evaluate_all("els => els.map(e => e.title)")
    OUT.append({"tools": tools})
    has_marker = any("马克笔" in (t or "") for t in tools)
    OUT.append({"marker_tool_removed": not has_marker})

    # 点便签工具
    sticky = page.locator(".dslw-note-tool[data-tool='sticky']")
    if sticky.count() == 0:
        OUT.append("sticky tool missing")
    else:
        sticky.first.click()
        page.wait_for_timeout(200)
        # 拖拽画圈（需在画布世界内；用 canvas 元素定位偏移）
        canvas = page.locator("#canvas-world, #canvas, .dslw-canvas-world").first
        box = canvas.bounding_box()
        cx = box["x"] + box["width"] / 2
        cy = box["y"] + box["height"] / 2
        page.mouse.move(cx - 120, cy - 60)
        page.mouse.down()
        page.mouse.move(cx + 60, cy + 60, steps=8)
        page.mouse.up()
        page.wait_for_timeout(600)
        # 统计批注图元（圈+便签应成一套）
        count = page.evaluate("""() => {
            const el = document.querySelector('.dslw-note-count, [class*=note-count]');
            return el ? el.textContent : null;
        }""")
        OUT.append({"note_count_text": count})

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
