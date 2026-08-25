"""验证：差异卡片一键跳回沙盘定位变化的卡"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:5178/"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1500, "height": 950})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(900)

    # —— 1. 版本历史：先快照 v1（基线静态契约没有任何探针观测） ——
    pg.click('.dslw-nav-item[data-nav="history"]')
    pg.wait_for_timeout(400)
    pg.locator('#sv-snap').click()
    pg.wait_for_timeout(500)
    print("[v1] snapshot taken, versions badge =", pg.locator('.dslw-nav-item[data-nav="history"] .dslw-nav-badge-num').inner_text())

    # —— 2. 回沙盘，选一张卡埋探针并观测一次（产生契约证据，制造 v2 与 v1 的差异） ——
    pg.click('.dslw-nav-item[data-nav="sandbox"]')
    pg.wait_for_timeout(300)
    card = pg.locator(".dslw-node").nth(3)
    card.click()
    pg.wait_for_timeout(300)
    if pg.locator(".dslw-node-probe-btn").count():
        pg.locator(".dslw-node-probe-btn").click()
        pg.wait_for_timeout(400)
    if pg.locator('[data-probe-run]').count():
        pg.locator('[data-probe-run]').first.click()
        pg.wait_for_timeout(400)

    # —— 3. 再快照 v2 ——
    pg.click('.dslw-nav-item[data-nav="history"]')
    pg.wait_for_timeout(400)
    pg.locator('#sv-snap').click()
    pg.wait_for_timeout(400)

    # —— 4. 点「对比」生成差异卡片 ——
    pg.locator('#sv-cmp-btn').click()
    pg.wait_for_timeout(500)
    n_rows = pg.locator("#sv-cmp-out .dslw-sv-issue").count()
    n_jump = pg.locator("#sv-cmp-out .dslw-sv-inode-jump").count()
    print(f"[diff] rows={n_rows} jump-buttons={n_jump}")
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_jump_diff.png")
    if n_jump == 0:
        print("!! no diff jump buttons — 差异卡片未生成"); raise SystemExit

    target = pg.locator("#sv-cmp-out .dslw-sv-inode-jump").first
    tlabel = target.inner_text()
    # —— 5. 点击差异卡片节点标签 → 应切回沙盘并定位到该卡 ——
    target.click()
    pg.wait_for_timeout(600)
    subview_hidden = pg.locator("#subview").get_attribute("hidden") is not None
    sandbox_visible = pg.locator(".dslw-canvas").is_visible()
    selected = pg.locator(".dslw-node.selected").count()
    sel_text = pg.locator(".dslw-node.selected").inner_text() if selected else ""
    print(f"[jump] subview-hidden={subview_hidden} sandbox-visible={sandbox_visible} selected-card={selected}")
    print(f"       jumped-to={tlabel!r} selected-shows={sel_text[:40]!r}")
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_jump_landed.png")

    ok = subview_hidden and sandbox_visible and selected == 1 and tlabel in sel_text
    print("[result]", "PASS" if ok else "FAIL")
    b.close()