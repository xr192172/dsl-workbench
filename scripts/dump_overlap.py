"""截取真实数据渲染效果，并打印每个卡片节点的实际矩形范围，确认重叠"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:5177/"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(800)

    # 确保默认源是真实数据
    print("sources:", pg.evaluate("() => Array.from(document.querySelectorAll('[data-src]')).map(x=>x.textContent.trim())"))

    nodes = pg.locator(".dslw-node")
    print("顶层 node 数:", nodes.count())
    for i in range(min(nodes.count(), 3)):
        n = nodes.nth(i)
        box = n.bounding_box()
        lbl = n.locator(".dslw-node-name").inner_text()
        print(f"[{i}] {lbl!r:30} x={box['x']:.0f} y={box['y']:.0f} w={box['width']:.0f} h={box['height']:.0f}")
        og = n.evaluate("el => el.outerHTML.slice(0, 160)")
        print("     outerHTML:", og)

    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_overlap.png")
    ic = pg.locator(".dslw-node-icon svg").count()
    icons = pg.evaluate("() => [].map.call(document.querySelectorAll('.dslw-node-icon'), c=>(c.querySelector('svg') ? 'SVG:'+(c.querySelector('svg').getAttribute('data-lucide')||'') : ('I:'+c.innerHTML.slice(0,60))))")
    print("icon count(svg):", ic, icons)
    print("screenshot saved")