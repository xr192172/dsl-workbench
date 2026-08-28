"""真实场景验收：
A) 选择模式：直接拖便签本身 → 便签移动（改位置）
B) 选择模式：从节点空白处拖节点 → 节点动 + 便签跟随
C) 画图模式：节点上画高亮 → 可画且锚定
"""
from playwright.sync_api import sync_playwright
import json

URL = "http://localhost:5173/"
API = "http://127.0.0.1:8123"
FEATURE = "death-source-fixture"

def api_clear():
    import urllib.request
    req = urllib.request.Request(
        API + "/api/canvas-notes",
        data=json.dumps({"feature": FEATURE, "canvas_notes": []}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(req, timeout=10)

def node_pos(page, id):
    return page.evaluate(f"() => {{ const st = window.__dslwContract.state; const p = st.pos.get('{id}'); return {{x: p.x, y: p.y}}; }}")

def sticky(page):
    return [x for x in page.evaluate("() => window.__dslwNotes.getNotes()") if x["type"] == "sticky"]

def drag(page, x0, y0, x1, y1):
    page.mouse.move(x0, y0)
    page.mouse.down()
    page.mouse.move(x1, y1, steps=8)
    page.wait_for_timeout(120)
    page.mouse.up()
    page.wait_for_timeout(250)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    api_clear()
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)

    node = page.locator(".dslw-node").first
    nb = node.bounding_box()
    node_id = page.evaluate("() => document.querySelector('.dslw-node').dataset.id")

    page.click("#note-toggle"); page.wait_for_timeout(200)
    page.click('.dslw-note-tool[data-tool="sticky"]'); page.wait_for_timeout(150)
    page.mouse.click(nb["x"] + nb["width"] * 0.7, nb["y"] + nb["height"] * 0.3)
    page.wait_for_timeout(200)
    ed = page.locator("textarea.dslw-note-editor")
    if ed.count():
        ed.fill("锚定测试"); ed.press("Tab")
    page.wait_for_timeout(300)
    s0 = sticky(page)[0]
    print("sticky0:", (s0.get("x"), s0.get("y")), "anchor:", s0.get("anchor"))
    assert s0.get("anchor"), "便签未锚定节点"

    # A) 选择模式拖便签本身（便签在节点 0.7w,0.3h 处）
    page.click('.dslw-note-tool[data-tool="select"]'); page.wait_for_timeout(150)
    sx0, sy0 = nb["x"] + nb["width"] * 0.7, nb["y"] + nb["height"] * 0.3
    drag(page, sx0, sy0, sx0 + 60, sy0 + 40)
    sA = sticky(page)[0]
    print("A drag-sticky delta:", (sA.get("x") - s0.get("x"), sA.get("y") - s0.get("y")))
    assert abs(sA.get("x") - s0.get("x")) > 30, "选择模式拖便签失败"

    # B) 从节点空白处（左上角）拖节点 → 节点动 + 便签跟随（断言：锚定偏移保持）
    pos0 = node_pos(page, node_id)
    nbx = node.bounding_box()
    drag(page, nbx["x"] + 15, nbx["y"] + 15, nbx["x"] + 165, nbx["y"] + 95)
    pos1 = node_pos(page, node_id)
    nd = (pos1["x"] - pos0["x"], pos1["y"] - pos0["y"])
    sB = sticky(page)[0]
    a = sB.get("anchor")
    off_now = (sB.get("x") - pos1["x"], sB.get("y") - pos1["y"])
    print("B drag-node: node delta", nd, "| sticky final offset vs node:", off_now, "| anchor.ox/oy:", (a["ox"], a["oy"]))
    assert nd[0] > 100, "选择模式拖节点失败"
    assert abs(off_now[0] - a["ox"]) <= 2 and abs(off_now[1] - a["oy"]) <= 2, "锚定批注未跟随节点（偏移漂移）"

    # C) 画图模式节点上画高亮 → 锚定
    nb2 = node.bounding_box()
    page.click('.dslw-note-tool[data-tool="highlight"]'); page.wait_for_timeout(150)
    page.mouse.move(nb2["x"] + 25, nb2["y"] + 25)
    page.mouse.down()
    page.mouse.move(nb2["x"] + nb2["width"] - 25, nb2["y"] + 35, steps=5)
    page.mouse.move(nb2["x"] + nb2["width"] - 35, nb2["y"] + nb2["height"] - 25, steps=5)
    page.mouse.up()
    page.wait_for_timeout(300)
    hl = [x for x in page.evaluate("() => window.__dslwNotes.getNotes()") if x["type"] == "highlight"]
    print("C highlight on node:", len(hl), "anchor:", hl[-1].get("anchor") if hl else None)
    assert hl and hl[-1].get("anchor"), "节点上画高亮未锚定"

    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
    print("ALL PASS")
