from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1680, "height": 960})
    err = []
    page.on("console", lambda m: err.append(m.text) if m.type == "error" else None)
    page.goto('http://localhost:5177')
    page.wait_for_load_state('networkidle')
    page.wait_for_selector('.dslw-node', timeout=8000)

    name = page.locator('#side-project-name').inner_text()
    status = page.locator('#side-project-status').inner_text()
    ver_cur = page.locator('#ver-cur').inner_text()
    issue_count = page.locator('#side-issue-count').inner_text()
    ds_options = page.locator('#ds-switch option').all_inner_texts()
    nodes = page.locator('.dslw-node').count()
    print(f"[project] name={name!r} status={status!r}")
    print(f"[footer] ver_cur={ver_cur!r}")
    print(f"[badge] issues={issue_count}")
    print(f"[ds-switch] options={ds_options}")
    print(f"[canvas] nodes={nodes}")
    print(f"[console-errors] {len(err)} -> {err if err else 'none'}")
    ok_default = ('design-canvas' in name) and ('death-source-fixture' not in name)
    print(f"[default-feature] design-canvas_as_default={ok_default}")

    # 探针管理：切到探针 tab，确认无 mock 文案
    page.locator('.dslw-nav-item[data-nav="probe"]').click()
    page.wait_for_timeout(300)
    body = page.locator('#subview').inner_text()
    has_mock_words = any(k in body for k in ['模拟流量', '伪造', 'mockProject', 'mock'])
    print(f"[probe-subview] mock_words_in_ui={has_mock_words}")

    page.screenshot(path='scripts/shots/verify_clean.png')
    browser.close()
    print("DONE")
