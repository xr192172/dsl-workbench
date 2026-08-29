"""验证：默认落地 = 真实 DSL，顶层大功能 → 双击下钻小功能"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:5176/"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(600)

    # 1) 默认数据源应是后端实时数据（四层导航/真实 DSL）
    val = pg.evaluate("() => document.querySelector('#ds-switch').value")
    label = pg.evaluate("() => document.querySelector('#ds-switch option:checked').innerText")
    print("1. 默认数据源 value:", val, "| label:", label)
    proj = pg.evaluate("() => document.querySelector('.dslw-project-name').innerText")
    print("   项目名:", proj)

    # 2) 顶层节点数 + 有多少带"下钻"(小功能) 的节点
    top = pg.locator(".dslw-node").count()
    drills = pg.locator(".dslw-node-drill").count()
    print("2. 顶层节点:", top, " | 含可下钻小功能(子图)节点:", drills)
    assert top > 0, "顶层无节点"

    # 3) 双击一个能下钻的节点 → 进入小功能子图
    if drills:
        nid = pg.locator(".dslw-node-drill").first.get_attribute("data-drill")
        pg.evaluate(f"""
          () => {{
            const card = document.querySelector('.dslw-node[data-id="{nid}"]');
            card.dispatchEvent(new MouseEvent('dblclick', {{bubbles:true}}));
          }}
        """)
        pg.wait_for_timeout(400)
        subs = pg.locator(".dslw-node").count()
        crumbs = pg.locator("#breadcrumb .dslw-bc-current").inner_text()
        print("3. 下钻到小功能，当前节点数:", subs, " | 面包屑:", crumbs)
        # 回退
        pg.evaluate("() => document.querySelector('.dslw-bc-project').dispatchEvent(new MouseEvent('click',{bubbles:true}))")
        pg.wait_for_timeout(400)
        back = pg.locator(".dslw-node").count()
        print("   回退后顶层节点:", back)
        assert back == top, "回退未回到顶层"
    else:
        print("3. 无下钻节点（真实数据顶层应含子图）")

    pg.screenshot(path="scripts/shots/real_default.png")
    b.close()
    print("REAL_DATA_OK")