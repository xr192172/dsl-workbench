from playwright.sync_api import sync_playwright

URL = "http://localhost:5179/"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(600)

    # 打开 DSL 源码页签
    page.evaluate("""() => { const it = document.querySelector('.dslw-nav-item[data-nav="source"]'); if (it) it.click(); }""")
    page.wait_for_timeout(500)
    editor = page.locator("#sv-editor")
    print("EDITOR exists:", editor.count() > 0)
    if editor.count() == 0:
        print("PAGE head:", page.content()[:300]); browser.close(); raise SystemExit
    print("EDITOR lines:", editor.input_value().count("\n") + 1)
    print("STATUS init:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))

    # 1) 坏 DSL：改首节点 x 为字符串 + 加悬空边（浏览器内改，避免大文本经 Playwright）
    page.evaluate("""() => {
      const V = window.__dslwValidation;
      const dsl = JSON.parse(JSON.stringify(V.state.rawDsl));
      dsl.geometry.nodes[0].x = 'not-a-number';
      dsl.geometry.edges = dsl.geometry.edges || [];
      dsl.geometry.edges.push({id:'bad_edge',from:'ghost-node',to:dsl.geometry.nodes[0].id,label:'flow'});
      const ed = document.querySelector('#sv-editor');
      ed.value = JSON.stringify(dsl, null, 2);
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    page.wait_for_timeout(900)
    print("STATUS broken:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))

    # 回到沙盘看横幅（预览模式）
    page.evaluate("""() => { const it = document.querySelector('.dslw-nav-item[data-nav="sandbox"]'); if (it) it.click(); }""")
    page.wait_for_timeout(500)
    print("BANNER broken (preview):", page.locator("#val-banner").inner_text().strip())
    print("CANVAS invalid nodes:", page.locator(".dslw-node-invalid").count())
    page.screenshot(path="p1_preview.png", full_page=False)

    # 2) JSON 语法错误
    page.evaluate("""() => { const it = document.querySelector('.dslw-nav-item[data-nav="source"]'); if (it) it.click(); }""")
    page.wait_for_timeout(400)
    page.evaluate("""() => {
      const ed = document.querySelector('#sv-editor');
      ed.value = '{ "geometry": { nodes: [ }';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    page.wait_for_timeout(900)
    print("STATUS syntax-err:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))

    # 3) 修好 → 应用（恢复 base）
    page.evaluate("""() => {
      const V = window.__dslwValidation;
      const ed = document.querySelector('#sv-editor');
      ed.value = JSON.stringify(V.state.rawDsl, null, 2);
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    page.wait_for_timeout(900)
    print("STATUS fixed:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))
    page.locator("#sv-apply").click()
    page.wait_for_timeout(600)
    print("AFTER APPLY status:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))

    # 4) 有效但不同 → 应用 → 再重置
    page.evaluate("""() => {
      const V = window.__dslwValidation;
      const dsl = JSON.parse(JSON.stringify(V.state.rawDsl));
      dsl.title = (dsl.title || '') + ' [沙盘改]';
      const ed = document.querySelector('#sv-editor');
      ed.value = JSON.stringify(dsl, null, 2);
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }""")
    page.wait_for_timeout(900)
    print("STATUS dirty:", page.locator("#sv-editstatus").inner_text().strip().replace("\n", " | "))
    page.locator("#sv-apply").click()
    page.wait_for_timeout(600)
    print("EDITOR has [沙盘改] after apply:", "沙盘改" in page.locator("#sv-editor").input_value())
    page.locator("#sv-reset").click()
    page.wait_for_timeout(600)
    print("EDITOR has [沙盘改] after reset:", "沙盘改" in page.locator("#sv-editor").input_value())

    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
