"""阶段 C · 批注层验收：六件套工具 + 持久化（写后端 + 重载恢复）
依赖：design-canvas serve 8123 + dsl-workbench dev 5173 均在运行（真实后端）。
画法用真实 mouse 事件（pointer capture 正常），断言走 __dslwNotes 钩子。
"""
from playwright.sync_api import sync_playwright
import urllib.request, json, time

URL = "http://localhost:5173/"
API = "http://127.0.0.1:8123"
FEATURE = "death-source-fixture"

def api_get_notes():
    with urllib.request.urlopen(API + "/api/canvas-notes?feature=" + FEATURE, timeout=10) as r:
        d = json.load(r)
    return d.get("canvas_notes", [])

def api_clear_notes():
    req = urllib.request.Request(
        API + "/api/canvas-notes",
        data=json.dumps({"feature": FEATURE, "canvas_notes": []}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)

def wait_for(page, expr, timeout=12000):
    deadline = time.time() + timeout / 1000
    while time.time() < deadline:
        if page.evaluate(expr):
            return True
        page.wait_for_timeout(250)
    return False

def notes(page):
    return page.evaluate("() => window.__dslwNotes.getNotes()")

def svg_rect(page):
    return page.evaluate("""() => {
      const r = document.querySelector('#annotations').getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }""")

def draw(page, pts):
    """在 #annotations 覆盖层上真实鼠标划线（client 坐标序列）"""
    page.mouse.move(pts[0][0], pts[0][1])
    page.mouse.down()
    for p in pts[1:]:
        page.mouse.move(p[0], p[1], steps=2)
    page.mouse.up()

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)

    # Phase 0 · 真实后端 + 批注钩子
    live = page.evaluate("() => window.__dslwLive || null")
    print("LIVE:", live)
    assert live and live.get("connected"), "未连接真实后端"
    hook_ready = page.evaluate("() => !!window.__dslwNotes")
    print("Hook ready:", hook_ready)
    assert hook_ready, "缺 __dslwNotes 钩子"
    rect = svg_rect(page)
    print("SVG overlay rect:", rect)
    assert rect["w"] > 100 and rect["h"] > 100, "批注覆盖层尺寸异常"

    # Phase 0.5 · 清场：清空后端残留（上次崩溃可能残留旧批注）+ 重载，保证幂等
    api_clear_notes()
    page.reload()
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1000)
    print("0.5 cleaned residual:", len(notes(page)))
    assert len(notes(page)) == 0, "清场后仍残留批注"

    # Phase 1 · 开启批注层 → 覆盖层激活 + 工具栏出现
    page.click("#note-toggle")
    page.wait_for_timeout(300)
    print("overlay active:", page.evaluate("() => document.querySelector('#annotations').classList.contains('active')"))
    print("toolbar visible:", page.locator(".dslw-note-toolbar").is_visible())
    assert page.evaluate("() => document.querySelector('#annotations').classList.contains('active')"), "覆盖层未激活"
    assert page.locator(".dslw-note-toolbar").is_visible(), "工具栏未出现"

    # Phase 2 · 高亮笔：画一条笔迹 → 生成 highlight 图元
    page.click('.dslw-note-tool[data-tool="highlight"]')
    page.wait_for_timeout(150)
    cx = rect["x"] + rect["w"] / 2
    cy = rect["y"] + rect["h"] / 2
    draw(page, [(cx - 160, cy - 60), (cx - 80, cy - 20), (cx + 20, cy - 80), (cx + 120, cy - 10), (cx + 160, cy - 60)])
    page.wait_for_timeout(200)
    n = notes(page)
    print("2. highlight notes:", len([x for x in n if x["type"] == "highlight"]))
    assert any(x["type"] == "highlight" for x in n), "高亮笔未生成图元"

    # Phase 3 · 箭头：画一条线段 → 生成 arrow 图元
    page.click('.dslw-note-tool[data-tool="arrow"]')
    page.wait_for_timeout(150)
    draw(page, [(cx - 140, cy + 60), (cx + 140, cy + 80)])
    page.wait_for_timeout(200)
    n = notes(page)
    print("3. arrow notes:", len([x for x in n if x["type"] == "arrow"]))
    assert any(x["type"] == "arrow" for x in n), "箭头未生成图元"

    # Phase 4 · 圈注：拖拽中心→边缘 → 生成 oval 图元（红虚线椭圆）
    page.click('.dslw-note-tool[data-tool="oval"]')
    page.wait_for_timeout(150)
    draw(page, [(cx - 40, cy + 20), (cx + 70, cy + 90)])
    page.wait_for_timeout(200)
    n = notes(page)
    ovals = [x for x in n if x["type"] == "oval"]
    print("4. oval notes:", [(round(x["points"][0][0]), round(x["points"][0][1]), round(abs(x["points"][1][0] - x["points"][0][0])), round(abs(x["points"][1][1] - x["points"][0][1]))) for x in ovals])
    assert ovals and abs(ovals[0]["points"][1][0] - ovals[0]["points"][0][0]) > 8, "圈注未生成椭圆图元"

    # Phase 5 · 便签：点按放置 → 编辑框输入 → 失焦提交
    # 注意：工具栏固定在画布左上角且含「删除整套」ctx，放置点需远离左侧（x > rect.w-140 区域）
    page.click('.dslw-note-tool[data-tool="sticky"]')
    page.wait_for_timeout(150)
    page.mouse.click(rect["x"] + rect["w"] - 80, rect["y"] + rect["h"] - 60)
    page.wait_for_timeout(200)
    editor = page.locator("textarea.dslw-note-editor")
    assert editor.count() > 0, "便签编辑框未出现"
    editor.fill("这里需要人工复核")
    editor.press("Tab")
    page.wait_for_timeout(250)
    n = notes(page)
    sticky = [x for x in n if x["type"] == "sticky"]
    print("5. sticky:", [(x.get("text"), round(x.get("x", 0)), round(x.get("y", 0))) for x in sticky])
    assert any(s.get("text") == "这里需要人工复核" for s in sticky), "便签文本未提交"

    # Phase 6 · 文本：点按放置 → 输入 → Enter 提交
    page.click('.dslw-note-tool[data-tool="text"]')
    page.wait_for_timeout(150)
    page.mouse.click(rect["x"] + rect["w"] - 220, rect["y"] + rect["h"] - 60)
    page.wait_for_timeout(200)
    editor = page.locator("textarea.dslw-note-editor")
    assert editor.count() > 0, "文本编辑框未出现"
    editor.fill("TODO: 补充边界")
    editor.press("Enter")
    page.wait_for_timeout(250)
    n = notes(page)
    txt = [x for x in n if x["type"] == "text"]
    print("6. text:", [(x.get("text"), round(x.get("w", 0))) for x in txt])
    assert any(t.get("text") == "TODO: 补充边界" for t in txt), "文本未提交"

    # Phase 6.5 · 批注套：同一会话（开→关一次批注层）内所有图元共享同一 groupId，一套=一个批注
    n = notes(page)
    gids = set(x.get("groupId") for x in n)
    print("6.5 groupIds:", gids, "| groupCount:", page.evaluate("() => window.__dslwNotes.groupCount()"))
    assert len(gids) == 1 and None not in gids, "同一会话批注应共享同一 groupId（一套=一个批注）"
    assert page.evaluate("() => window.__dslwNotes.groupCount()") == 1, "套计数应为 1"

    # Phase 6.6 · 悬停提示：悬停便签 → tooltip 显示 类型 + 内容 + 时间
    page.hover('#annotations [data-type="sticky"]')
    page.wait_for_timeout(250)
    tip = page.locator(".dslw-note-tip")
    print("6.6 tooltip visible:", tip.is_visible())
    assert tip.is_visible(), "悬停未显示 tooltip"
    tiptext = tip.text_content()
    print("6.6 tooltip text:", tiptext)
    assert "便签" in tiptext, "tooltip 缺类型名"
    assert "这里需要人工复核" in tiptext, "tooltip 缺内容摘要"
    page.mouse.move(8, 8)  # 移开 → tooltip 隐藏
    page.wait_for_timeout(150)
    print("6.6 tooltip hidden:", tip.is_visible() is False)
    assert not tip.is_visible(), "移开后 tooltip 未隐藏"
    page.screenshot(path="c_stage_created.png", full_page=False)

    # Phase 7 · 持久化：防抖写后端 → GET 校验计数
    ok = wait_for(page, f"() => window.__dslwNotes.getNotes().length >= {len(notes(page))}", 5000)
    time.sleep(1.0)  # 等防抖 800ms + 请求落地
    backend = api_get_notes()
    print("7. backend notes count:", len(backend), "| frontend:", len(notes(page)))
    assert len(backend) == len(notes(page)) and len(backend) >= 5, "后端未同步批注数据"
    b_gids = set(x.get("groupId") for x in backend)
    print("7. backend groupIds:", b_gids)
    assert len(b_gids) == 1 and None not in b_gids, "后端持久化丢失套归属"

    # Phase 8 · 重载恢复：刷新页面 → loadNotes 拉回批注 → 画布重建图元
    page.reload()
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)
    ok = wait_for(page, f"() => window.__dslwNotes.getNotes().length === {len(backend)}")
    print("8. restored count:", len(notes(page)))
    assert ok, "重载后批注未恢复"
    assert page.evaluate("() => document.querySelectorAll('#annotations .note').length") == len(backend), "重载后 SVG 图元缺失"
    r_gids = set(x.get("groupId") for x in notes(page))
    print("8. restored groupIds:", r_gids)
    assert len(r_gids) == 1 and None not in r_gids, "重载后套归属丢失"
    page.screenshot(path="c_stage_restored.png", full_page=False)

    # Phase 8.5 · 节点锚定跟随：在节点上放便签 → 选择工具拖节点 → 断言锚定偏移保持
    page.click("#note-toggle")
    page.wait_for_timeout(200)
    page.click('.dslw-note-tool[data-tool="sticky"]')
    page.wait_for_timeout(150)
    node_el = page.locator(".dslw-node").first
    nbb = node_el.bounding_box()
    node_id = page.evaluate("() => document.querySelector('.dslw-node').dataset.id")
    page.mouse.click(nbb["x"] + nbb["width"] * 0.6, nbb["y"] + nbb["height"] * 0.4)
    page.wait_for_timeout(200)
    ed = page.locator("textarea.dslw-note-editor")
    if ed.count():
        ed.fill("锚定跟随")
        ed.press("Tab")
    page.wait_for_timeout(300)
    anch = [x for x in notes(page) if x["type"] == "sticky" and x.get("text") == "锚定跟随"]
    print("8.5 anchored sticky anchor:", anch[0].get("anchor") if anch else None)
    assert anch and anch[0].get("anchor"), "节点上放便签未锚定（缺 anchor）"
    a = anch[0]["anchor"]
    # 选择工具（SVG 透传空白区）→ 从节点左上角空白处拖节点
    page.click('.dslw-note-tool[data-tool="select"]')
    page.wait_for_timeout(150)
    pos0 = page.evaluate(f"() => {{ const st=window.__dslwContract.state; const p=st.pos.get('{node_id}'); return {{x:p.x,y:p.y}}; }}")
    nbb2 = page.locator(".dslw-node").first.bounding_box()
    page.mouse.move(nbb2["x"] + 12, nbb2["y"] + 12)
    page.mouse.down()
    page.mouse.move(nbb2["x"] + 162, nbb2["y"] + 92, steps=8)
    page.wait_for_timeout(150)
    page.mouse.up()
    page.wait_for_timeout(300)
    pos1 = page.evaluate(f"() => {{ const st=window.__dslwContract.state; const p=st.pos.get('{node_id}'); return {{x:p.x,y:p.y}}; }}")
    assert (pos1["x"] - pos0["x"]) > 100, "选择模式下节点拖不动（SVG 未透传）"
    anch2 = [x for x in notes(page) if x["type"] == "sticky" and x.get("text") == "锚定跟随"][0]
    off = (anch2["x"] - pos1["x"], anch2["y"] - pos1["y"])
    print("8.5 after drag: node", (pos1["x"], pos1["y"]), "sticky", (anch2["x"], anch2["y"]), "offset", off)
    assert abs(off[0] - a["ox"]) <= 2 and abs(off[1] - a["oy"]) <= 2, "锚定批注未跟随节点移动"
    print("8.5 PASS: 锚定批注精确跟随节点")
    # Phase 8.6 · 马克笔锚定跟随：高亮从节点外（上方/下方空白）起笔、笔迹中心落在节点内 → 补锚定，拖节点后整条笔迹跟随
    page.click('.dslw-note-tool[data-tool="highlight"]')
    page.wait_for_timeout(150)
    hsvg = svg_rect(page)
    hbb = page.locator(".dslw-node").first.bounding_box()
    node_id2 = page.evaluate("() => document.querySelector('.dslw-node').dataset.id")
    cx2, cy2 = hbb["x"] + hbb["width"] / 2, hbb["y"] + hbb["height"] / 2
    # 竖直笔迹：节点上方空白起笔 → 穿过节点中心 → 节点下方空白收笔（两端都在节点外，中心在节点内）
    draw(page, [(cx2, hsvg["y"] + 20), (cx2, hsvg["y"] + hsvg["h"] - 20)])
    page.wait_for_timeout(300)
    hl = [x for x in notes(page) if x["type"] == "highlight" and x.get("anchor")]
    print("8.6 anchored highlights:", len(hl), "| new:", hl[-1].get("anchor") if hl else None)
    assert hl and hl[-1]["anchor"]["nodeId"] == node_id2, "马克笔从节点外起笔未补锚定"
    a6 = hl[-1]["anchor"]
    p6 = hl[-1]["points"][0]
    # 切回选择工具（SVG 透传空白区）→ 再拖一次节点
    page.click('.dslw-note-tool[data-tool="select"]')
    page.wait_for_timeout(150)
    posA = page.evaluate(f"() => window.__dslwContract.state.pos.get('{node_id2}')")
    hbb3 = page.locator(".dslw-node").first.bounding_box()
    page.mouse.move(hbb3["x"] + 12, hbb3["y"] + 12)
    page.mouse.down()
    page.mouse.move(hbb3["x"] + 162, hbb3["y"] + 92, steps=8)
    page.wait_for_timeout(150)
    page.mouse.up()
    page.wait_for_timeout(300)
    posB = page.evaluate(f"() => window.__dslwContract.state.pos.get('{node_id2}')")
    hl2 = [x for x in notes(page) if x["type"] == "highlight" and x.get("anchor")][-1]
    p62 = hl2["points"][0]
    dnode = (posB["x"] - posA["x"], posB["y"] - posA["y"])
    dhl = (p62[0] - p6[0], p62[1] - p6[1])
    print("8.6 after drag: node", dnode, "highlight", dhl)
    assert abs(dhl[0] - dnode[0]) <= 2 and abs(dhl[1] - dnode[1]) <= 2, "马克笔笔迹未随节点移动"
    print("8.6 PASS: 马克笔笔迹精确跟随节点")
    page.click("#note-toggle")  # 退出批注层
    page.wait_for_timeout(200)

    # Phase 9 · 恢复现场：清空批注 → 后端为空（保持 fixture 干净）
    page.evaluate("() => window.__dslwNotes.clearAll()")
    time.sleep(1.2)
    backend = api_get_notes()
    print("9. cleaned backend count:", len(backend))
    assert len(backend) == 0, "清理后后端仍有批注残留"
    page.screenshot(path="c_stage_cleaned.png", full_page=False)

    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
    print("VERIFY_C PASS")
