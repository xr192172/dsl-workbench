from playwright.sync_api import sync_playwright

URL = 'http://localhost:5174'

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1680, "height": 960})
    err = []
    page.on("console", lambda m: err.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: err.append("PAGEERROR " + str(e)))

    page.goto(URL)
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.dslw-node', timeout=8000)

    # —— 默认：mock 骨架 ——
    nodes = page.locator('.dslw-node').count()
    paths = page.locator('.dslw-connections path').count()
    bc = page.locator('.dslw-bc-project').inner_text()
    sel = page.locator('#ds-switch')
    opts = sel.locator('option').count()
    print(f"[mock] data-source options={opts} nodes={nodes} connections={paths} bc={bc}")

    # —— 切换真实 conveyor ——
    sel.select_option('conveyor')
    page.wait_for_timeout(500)
    nodes2 = page.locator('.dslw-node').count()
    bc2 = page.locator('.dslw-bc-project').inner_text()
    print(f"[conveyor] nodes={nodes2} bc={bc2}")

    # 首个节点是否带 样式/角色徽标/可展开
    role = page.locator('.dslw-node-role').first.inner_text()
    has_drill = page.locator('.dslw-node-drill').count()
    print(f"[conveyor] first-role={role} drill-buttons={has_drill}")

    # 点击一个节点出面板（真实坐标有重叠，用 JS 强制派发到最上层的那个）
    page.locator('.dslw-node').first.dispatch_event('pointerdown')
    page.wait_for_timeout(300)
    panel_title = page.locator('.dslw-panel-title').inner_text()
    tabs = page.locator('.dslw-tab').all_inner_texts()
    print(f"[conveyor] panel_title={panel_title} tabs={tabs}")

    # 有子图则用展开按钮下钻
    if has_drill:
        page.locator('.dslw-node-drill').first.dispatch_event('click')
        page.wait_for_timeout(600)
        cur = page.locator('.dslw-bc-current').inner_text()
        print(f"[drill] current-crumb={cur} depth-nodes={page.locator('.dslw-node').count()} paths={page.locator('.dslw-connections path').count()}")

        # 面包屑回退到顶层
        page.locator('.dslw-bc-project').click()
        page.wait_for_timeout(400)
        print(f"[back] node-count={page.locator('.dslw-node').count()}")

    page.screenshot(path='scripts/shots/dslw_ir_conveyor.png')

    page.goto(URL)
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.dslw-node')
    page.locator('#ds-switch').select_option('mock')
    page.wait_for_timeout(400)
    print(f"[back-to-mock] node-count={page.locator('.dslw-node').count()}")

    print(f"[console-errors] {len(err)} -> {err if err else 'none'}")
    browser.close()
    print("DONE")