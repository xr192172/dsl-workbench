"""切换冒烟：四层导航 ↔ 后端实时「真实 DSL」双向切换，验证最深下钻后切回导航不再静默失败。
   —— 原 conveyor（Agent-shell 上下文传送带）已下掉，真实 DSL 现由后端 live:* 源承载。"""
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1680, "height": 960})
    err = []
    page.on("console", lambda m: err.append(m.text) if m.type == "error" else None)
    page.goto('http://localhost:5177')
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.dslw-node', timeout=8000)

    def ds_options():
        return page.locator('#ds-switch option').all_inner_texts()

    def switch_to(needle):
        page.evaluate("""
          (needle) => {
            const sel = document.querySelector('#ds-switch');
            for (let i = 0; i < sel.options.length; i++) {
              if (sel.options[i].text.includes(needle)) {
                sel.value = sel.options[i].value;
                sel.dispatchEvent(new Event('change'));
                break;
              }
            }
          }
        """, needle)
        page.wait_for_timeout(600)

    # 0) 初始默认 = 四层导航
    print(f"[0] init name={page.locator('#side-project-name').inner_text()!r}")
    print(f"    ds-options={ds_options()}")

    # 1) 切到后端实时「真实 DSL」
    switch_to('真实')
    print(f"[1] switched->real name={page.locator('#side-project-name').inner_text()!r}")

    # 2) 一直下钻到最深处（点展开子图按钮直到没有为止）
    #    真实 DSL 布局范围大，节点可能落在视口外 → 用 JS 强制派发，绕过 playwright 视口检查
    depth = 0
    while True:
        drill = page.locator('.dslw-node-drill').first
        if drill.count() == 0:
            break
        drill.dispatch_event('click')
        page.wait_for_timeout(400)
        depth += 1
        if depth > 6:
            break
    print(f"[2] drilled depth={depth}")

    # 3) 切回四层导航 —— 之前这里会静默失败
    switch_to('四层导航')
    name_after = page.locator('#side-project-name').inner_text()
    nodes = page.locator('.dslw-node').count()
    print(f"[3] switched->nav name={name_after!r} nodes={nodes}")
    print(f"    jumped_ok={'四层导航' in name_after or 'design-canvas' in name_after}")

    # 4) 反向再切回真实 DSL，确认双向都通
    switch_to('真实')
    print(f"[4] back->real name={page.locator('#side-project-name').inner_text()!r}")

    print(f"[console-errors] {len(err)} -> {err if err else 'none'}")
    b.close()
    print("DONE")
