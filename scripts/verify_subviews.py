"""验证：左侧导航 4 个子视图（版本历史/问题清单/DSL源码/同步记录）渲染真实数据"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:8931/"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(800)

    # 默认：沙盘可见，子视图隐藏
    print("[sandbox] canvas hidden =", pg.locator("#canvas").is_hidden())
    print("[sandbox] subview hidden =", pg.locator("#subview").is_hidden())

    # 逐个点击 nav，检查子视图渲染
    checks = {
        "history": "版本历史",
        "issues": "问题清单",
        "source": "DSL 源码",
        "sync": "同步记录",
    }
    for nav_k, title in checks.items():
        pg.click(f'.dslw-nav-item[data-nav="{nav_k}"]')
        pg.wait_for_timeout(500)
        sv_title = pg.locator("#subview .dslw-sv-title").first
        canvas_hidden = pg.locator("#canvas").is_hidden()
        has_title = sv_title.count() == 1 and title in sv_title.inner_text()
        body_el = pg.locator("#subview .dslw-sv-body").first
        body_len = len(body_el.inner_text().strip()) if body_el.count() else 0
        sel = f'.dslw-nav-item[data-nav="{nav_k}"]'
        active = pg.locator(sel).get_attribute("class", timeout=3000).strip()
        print(f"[{nav_k}] canvas_hidden={canvas_hidden} title_ok={has_title} body_len={body_len} cls={active}")
        pg.screenshot(path=f"d:/project_develop/dsl-workbench/scripts/_subview_{nav_k}.png")

    # 回沙盘
    pg.click('.dslw-nav-item[data-nav="sandbox"]')
    pg.wait_for_timeout(300)
    print("[back] canvas hidden =", pg.locator("#canvas").is_hidden(), "subview hidden =", pg.locator("#subview").is_hidden())

    # 侧栏问题数徽标是否被更新为真实聚合值
    print("[badge] issue-count =", pg.locator("#side-issue-count").inner_text().strip())
    print("done")