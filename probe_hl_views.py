from playwright.sync_api import sync_playwright
import time, json

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    logs = []
    page.on("console", lambda m: logs.append(m.text) if m.type in ("error", "warning") else None)
    page.goto("http://localhost:5173", wait_until="networkidle")
    page.wait_for_timeout(2500)

    def snap(tag):
        page.screenshot(path=f"hl_{tag}.png")
        print(f"[{tag}] url ok, canvas nodes:", page.locator(".dslw-node").count())

    def highlight_report(tag):
        nodes = page.locator(".dslw-node")
        total = nodes.count()
        hl_in = page.locator(".dslw-node-hl-in").count()
        hl_out = page.locator(".dslw-node-hl-out").count()
        dim = page.locator(".dslw-node-hl-dim").count()
        sel = page.locator(".dslw-node.selected").count()
        print(f"[{tag}] nodes={total} selected={sel} hl_in={hl_in} hl_out={hl_out} dim={dim}")
        return {"tag": tag, "nodes": total, "sel": sel, "in": hl_in, "out": hl_out, "dim": dim}

    # 1) L1 root
    page.wait_for_timeout(1500)
    print("== L1 root ==")
    r1 = highlight_report("L1_root")

    # 2) drill intro -> L2 features
    drill = page.locator(".dslw-node-drill").first
    if drill.count():
        drill.click()
        page.wait_for_timeout(1200)
        print("== L2 features ==")
        snap("L2_features")
        r2 = highlight_report("L2_initial")
        # click a feature node (pick one with data-id nav:feat)
        feat = page.locator('.dslw-node[data-id^="nav:feat:"]').first
        if feat.count():
            feat.click()
            page.wait_for_timeout(600)
            r2b = highlight_report("L2_click_feat")
        else:
            r2b = None

    # 3) drill into a feature -> L3 steps
    drill = page.locator(".dslw-node-drill").first
    if drill.count():
        drill.click()
        page.wait_for_timeout(1200)
        print("== L3 steps ==")
        snap("L3_steps")
        r3 = highlight_report("L3_initial")
        # click s2 (f3:2->f3:3 has flow), select by label maybe; try data-id ending :s2
        step2 = page.locator('.dslw-node[data-id$=":s2"]')
        print(f"[L3] s2 node count: {step2.count()}")
        if step2.count():
            step2.first.click()
            page.wait_for_timeout(600)
            r3b = highlight_report("L3_click_s2")
            sel_label = page.locator(".dslw-node.selected .dslw-node-name").first.inner_text()
            print(f"[L3] selected node label: {sel_label}")
        else:
            r3b = None

    # 4) drill into step s2 -> L4 files（f3:s2 有可见文件边 tiered.ts→trace.ts(Tiered)）
    step2 = page.locator('.dslw-node[data-id$=":s2"]')
    print(f"[L4] s2 count: {step2.count()}")
    if step2.count():
        drill2 = step2.first.locator(".dslw-node-drill")
        print(f"[L4] s2 drill btn count: {drill2.count()}")
        if drill2.count():
            drill2.first.click()
            page.wait_for_timeout(1200)
            print("== L4 files (step s2) ==")
            snap("L4_files")
            r4 = highlight_report("L4_initial")
            # 点击产出者 tiered.ts（出边 Tiered → trace.ts）：下游 trace.ts 应染红
            tiered = page.locator('.dslw-node', has_text="tiered.ts")
            print(f"[L4] tiered.ts count: {tiered.count()}")
            if tiered.count():
                tiered.first.click()
                page.wait_for_timeout(600)
                snap("L4_click_tiered")
                r4b = highlight_report("L4_click_tiered")
                trace = page.locator('.dslw-node.dslw-node-hl-out', has_text="trace.ts").count()
                print(f"[L4] trace.ts hl-out count: {trace}")
            else:
                r4b = None
        else:
            r4b = None

    print("===== REPORT =====")
    print(json.dumps({"L1": r1, "L2_init": r2, "L2_click": r2b, "L3_init": r3, "L3_click": r3b, "L4_init": r4, "L4_click": r4b}, ensure_ascii=False, indent=1))
    errs = [l for l in logs if "error" in l.lower()]
    print("console errors:", len(errs))
    for e in errs[:5]:
        print("  ", e[:200])
    browser.close()
