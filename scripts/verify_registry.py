"""冒烟：数据名注册表面板 —— 触发按钮存在、可打开、含统计/校验区块"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:5175/"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(400)

    # 1) 触发按钮在
    trigger = pg.locator("#registry-trigger")
    print("1. registry-trigger visible:", trigger.is_visible())

    # 2) 点开后注册表悬浮窗打开
    trigger.dispatch_event("click")
    pg.wait_for_timeout(400)
    panel = pg.locator("#registry")
    has_open = panel.evaluate("el => el.classList.contains('is-open')")
    print("2. registry panel is-open:", has_open)
    print("3. panel has content:", len(pg.locator("#registry .dslw-registry-stats").inner_text().strip()) > 0)

    body = pg.locator("#registry").inner_text()
    print("4. stats line:", [l for l in body.splitlines() if "数据名" in l or "校验" in l][:3])

    pg.screenshot(path="scripts/_registry_smoke.png")
    b.close()
    print("SMOKE_OK")