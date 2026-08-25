"""验证：接线来源 + 定稿同步 驱动同步记录与版本历史累积"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:8931/"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(800)

    print("初始 issue-count =", pg.locator("#side-issue-count").inner_text().strip())
    print("初始 版本数 nav =", pg.locator('.dslw-nav-item[data-nav="history"] .dslw-nav-badge-num').inner_text().strip())

    # 1) 打开一个节点的来源接线编辑器
    chip = pg.locator("[data-src-open]").first
    chip.click()
    pg.wait_for_timeout(400)
    print("来源编辑器可见 =", pg.locator("#srcedit").is_visible())
    sel_opts = pg.locator("#src-select option").count()
    print("候选来源数 =", sel_opts)

    # 2) 选择第一个候选并接线
    if sel_opts and sel_opts > 1:
        pg.locator("#src-select").select_option(index=1)
        pg.locator("#src-add").click()
        pg.wait_for_timeout(400)
    pg.locator("#src-done").click()
    pg.wait_for_timeout(300)

    # 3) 定稿同步
    pg.locator("#sync-finalize").click()
    pg.wait_for_timeout(500)

    # 4) 看同步记录
    pg.click('.dslw-nav-item[data-nav="sync"]')
    pg.wait_for_timeout(400)
    sync_items = pg.locator("#subview .dslw-sv-sync").count()
    print("同步记录条目数 =", sync_items)
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_flow_sync.png")

    # 5) 看版本历史（应新增 v2 定稿）
    pg.click('.dslw-nav-item[data-nav="history"]')
    pg.wait_for_timeout(400)
    vers = pg.locator("#subview .dslw-sv-ver").count()
    print("版本卡片数 =", vers)
    names = pg.evaluate("() => [].map.call(document.querySelectorAll('#subview .dslw-sv-verhead b'), b=>b.textContent)")
    print("版本名 =", names)
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_flow_history.png")
    print("done")