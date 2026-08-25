"""V2冒烟：免连线渲染 —— 底图无数据流线、卡片有产出/来源chip、选中埋点亮起+面板flowcard"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:5175/"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(500)

    # 1) 底图默认无 flow 连线（无选中时 flow-reveal 应为 0）
    n0 = pg.locator("svg.dslw-connections path.flow-reveal").count()
    print("1. base flow-lines(selected=none):", n0)

    # 2) 节点卡片有数据名 chips（产出 pro / 来源 con）
    pro = pg.locator(".dslw-node-pro").count()
    con = pg.locator(".dslw-node-con").count()
    print("2. node chips  .dslw-node-pro:", pro, " .dslw-node-con:", con)

    # 3) 选中有"来源"的节点 → 埋点亮起 + 面板 flowcard
    if con:
        pg.evaluate("""() => {
          const el = document.querySelector('.dslw-node-con');
          const card = el.closest('.dslw-node');
          card.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, clientX:0, clientY:0}));
        }""")
        pg.wait_for_timeout(400)
        n1 = pg.locator("svg.dslw-connections path.flow-reveal").count()
        fc = pg.locator(".dslw-flowcard").count()
        has_src = ".dslw-flowcard-t" in pg.locator(".dslw-flowcard").inner_text() if fc else False
        print("3. selected: flow-reveal:", n1, " flowcard:", fc)
        if fc:
            print("   flowcard text:", pg.locator(".dslw-flowcard").inner_text().replace(chr(10), " | ")[:160])

    pg.screenshot(path="scripts/_v2_smoke.png")
    b.close()
    print("V2_SMOKE_OK")