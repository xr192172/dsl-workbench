from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)

    # —— 桌面（全尺寸工作台）——
    page = browser.new_page(viewport={"width": 1680, "height": 960})
    page.goto('http://localhost:5173')
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.dslw-node', timeout=8000)

    err = []
    page.on("console", lambda m: err.append(m.text) if m.type == "error" else None)

    nodes = page.locator('.dslw-node').count()
    paths = page.locator('.dslw-connections path').count()
    panel_title = page.locator('.dslw-panel-title').inner_text()
    print(f"[desktop] nodes={nodes} connections={paths} panel_title={panel_title}")

    # 点击节点 -> 面板切换
    page.locator('.dslw-node[data-id="issue-detector"]').click()
    page.wait_for_timeout(300)
    print(f"[interact] after click title={page.locator('.dslw-panel-title').inner_text()}")

    # 切换 tab 参数配置
    page.locator('.dslw-tab[data-tab="params"]').click()
    page.wait_for_timeout(200)
    print(f"[interact] params pane active={page.locator('.dslw-panel-section[data-pane="params"]').evaluate("e=>e.classList.contains('is-active')")}")

    # 缩放
    page.locator('#zoom-in').click()
    print(f"[interact] zoom={page.locator('#zoom-val').inner_text()}")

    # 采纳一个 issue（先回到 issue-detector，默认 tab 是 issues）重新选择
    page.locator('.dslw-node[data-id="compute-processor"]').click()
    page.locator('.dslw-issue-btn[data-action="accept"]').first.click()
    page.wait_for_timeout(200)
    print(f"[interact] issue resolved class={page.locator('.dslw-issue').first.evaluate("e=>e.classList.contains('resolved')")}")

    page.screenshot(path='scripts/shots/dslw_desktop.png')

    # —— 平板（面板变抽屉）——
    t = browser.new_page(viewport={"width": 1024, "height": 800})
    t.goto('http://localhost:5173')
    t.wait_for_load_state('networkidle')
    t.wait_for_selector('.dslw-node')
    t.screenshot(path='scripts/shots/dslw_tablet.png')

    # —— 手机（侧栏变抽屉）——
    m = browser.new_page(viewport={"width": 390, "height": 844})
    m.goto('http://localhost:5173')
    m.wait_for_load_state('networkidle')
    m.wait_for_selector('.dslw-node')
    m.locator('#menu-btn').click()
    m.wait_for_timeout(400)
    sidebar_open = m.locator('#sidebar').evaluate("e=>e.classList.contains('is-open')")
    m.screenshot(path='scripts/shots/dslw_mobile.png')
    print(f"[mobile] sidebar_open={sidebar_open}")

    # console 错误
    print(f"[console-errors] {len(err)} -> {err if err else 'none'}")
    browser.close()
    print("DONE")