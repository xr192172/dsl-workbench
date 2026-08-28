from playwright.sync_api import sync_playwright

URL = "http://localhost:5180/"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)

    ready = page.evaluate("() => !!window.__dslwRef")
    print("HOOK ready:", ready)
    if not ready:
        print("PAGE head:", page.content()[:300]); browser.close(); raise SystemExit

    info = page.evaluate("""() => {
      const R = window.__dslwRef;
      const reg = R.state.reg;
      if (!reg) return { ok: false };
      return { ok: true, count: reg.names.length, names: reg.names.map(d => ({key:d.key, name:d.name, producer:d.producer.label, cons:d.consumers.map(c=>c.label)})) };
    }""")
    print("REG names:", info["count"] if info["ok"] else "NO REG")
    if not info["ok"] or info["count"] == 0:
        print("PAGE head:", page.content()[:300]); browser.close(); raise SystemExit
    for n in info["names"][:6]:
        print("  -", n["name"], "| 产出:", n["producer"], "| 消费:", n["cons"])

    # 真实交互：打开注册表悬浮窗，点第一个「引用」按钮
    page.click("#registry-trigger")
    page.wait_for_timeout(400)
    refBtns = page.locator(".dslw-regname-ref")
    print("REF buttons in registry:", refBtns.count())
    if refBtns.count() == 0:
        print("PAGE head:", page.content()[:300]); browser.close(); raise SystemExit
    refBtns.first.click()
    page.wait_for_timeout(500)

    refState = page.evaluate("() => ({ refName: window.__dslwRef.state.refName, d: window.__dslwRef.refData() })")
    d = refState["d"]
    print("REF state refName:", refState["refName"])
    print("REF data name:", d["name"] if d else None, "| producer:", d["producer"]["label"] if d else None, "| consumers:", len(d["consumers"]) if d else 0)
    print("CANVAS def nodes:", page.locator(".dslw-node-ref.def").count())
    print("CANVAS use nodes:", page.locator(".dslw-node-ref.use").count())
    print("PANEL title:", page.locator("#panel .dslw-panel-title").inner_text().strip())
    print("PANEL ref items:", page.locator(".dslw-ref-item").count())
    print("REG active row:", page.locator(".dslw-regname.active").count())
    page.screenshot(path="p2_refgraph.png", full_page=False)

    # 点击引用位置项 → 定位节点，面板切回节点详情，画布高亮退出
    if page.locator(".dslw-ref-item[data-ref-go]").count() > 0:
        page.locator(".dslw-ref-item[data-ref-go]").first.click()
        page.wait_for_timeout(500)
        print("AFTER GO refName:", page.evaluate("() => window.__dslwRef.state.refName"))
        print("AFTER GO panel title:", page.locator("#panel .dslw-panel-title").inner_text().strip())
        print("AFTER GO selected:", page.evaluate("() => window.__dslwRef.state.selectedId"))
        print("AFTER GO ref nodes on canvas:", page.locator(".dslw-node-ref.def").count() + page.locator(".dslw-node-ref.use").count())
        page.screenshot(path="p2_aftergo.png", full_page=False)

        # 注册表仍开着：点第一个「引用」进入图谱 → 点「收起」退出
        onBtns = page.locator(".dslw-regname-ref.on")
        if onBtns.count() == 0:
            page.locator(".dslw-regname-ref").first.click()
            page.wait_for_timeout(400)
            print("RE-ENTER refName:", page.evaluate("() => window.__dslwRef.state.refName"))
            page.locator(".dslw-regname-ref.on").first.click()
            page.wait_for_timeout(400)
        else:
            onBtns.first.click()
            page.wait_for_timeout(400)
        print("AFTER EXIT refName:", page.evaluate("() => window.__dslwRef.state.refName"))
        print("CANVAS ref nodes after exit:", page.locator(".dslw-node-ref.def").count() + page.locator(".dslw-node-ref.use").count())

    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
