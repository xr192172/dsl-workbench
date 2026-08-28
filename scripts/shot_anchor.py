"""验收截图：节点拖动前后，锚定批注跟随节点"""
from playwright.sync_api import sync_playwright
import urllib.request, json, time

URL = "http://localhost:5173/"
API = "http://127.0.0.1:8123"
FEATURE = "death-source-fixture"

def api_clear_notes():
    req = urllib.request.Request(API + "/api/canvas-notes",
        data=json.dumps({"feature": FEATURE, "canvas_notes": []}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    page.goto(URL); page.wait_for_load_state("networkidle"); page.wait_for_timeout(1200)
    api_clear_notes(); page.reload(); page.wait_for_load_state("networkidle"); page.wait_for_timeout(1000)

    # 开批注层：高亮圈住节点 + 节点上贴便签
    page.click("#note-toggle"); page.wait_for_timeout(300)
    node_el = page.locator(".dslw-node").first
    nbb = node_el.bounding_box()

    page.click('.dslw-note-tool[data-tool="highlight"]'); page.wait_for_timeout(150)
    page.mouse.move(nbb["x"]-10, nbb["y"]-10); page.mouse.down()
    page.mouse.move(nbb["x"]+nbb["width"]+10, nbb["y"]-10, steps=4)
    page.mouse.move(nbb["x"]+nbb["width"]+10, nbb["y"]+nbb["height"]+10, steps=4)
    page.mouse.move(nbb["x"]-10, nbb["y"]+nbb["height"]+10, steps=4)
    page.mouse.move(nbb["x"]-10, nbb["y"]-10, steps=4)
    page.mouse.up(); page.wait_for_timeout(200)

    page.click('.dslw-note-tool[data-tool="sticky"]'); page.wait_for_timeout(150)
    page.mouse.click(nbb["x"]+nbb["width"]*0.6, nbb["y"]+nbb["height"]*0.4); page.wait_for_timeout(200)
    ed = page.locator("textarea.dslw-note-editor")
    if ed.count(): ed.fill("批注跟随节点"); ed.press("Tab")
    page.wait_for_timeout(400)

    # 选择工具 → 截图"拖动前"
    page.click('.dslw-note-tool[data-tool="select"]'); page.wait_for_timeout(200)
    page.screenshot(path="anchor_before.png", full_page=False)

    # 拖节点（从节点内部出发、斜向穿过高亮框下沿，验证拖动不中断）
    page.mouse.move(nbb["x"]+12, nbb["y"]+12); page.mouse.down()
    page.mouse.move(nbb["x"]+252, nbb["y"]+132, steps=12); page.wait_for_timeout(200)
    page.mouse.up(); page.wait_for_timeout(500)
    page.screenshot(path="anchor_after.png", full_page=False)
    print("node bb before:", nbb)
    print("node bb after:", page.locator(".dslw-node").first.bounding_box())
    browser.close()
    print("DONE")
