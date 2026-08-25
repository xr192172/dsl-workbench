"""验证：卡片埋探针 → 运行观测 → 残留自检 + 端口形状标签 + 探针管理子视图"""
from playwright.sync_api import sync_playwright

URL = "http://localhost:8931/"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1500, "height": 950})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(900)

    # —— 端口形状标签：逐一下钻容器，找带 shapes(subview 明细节点) 的那个 ——
    #    真实数据里只有「ContextComposition(最终上下文组装)」的子节点带 shapes
    n_drills = pg.locator(".dslw-node-drill").count()
    shape_found = False
    for i in range(n_drills):
        pg.locator(".dslw-node-drill").nth(i).click()
        pg.wait_for_timeout(400)
        sc = pg.locator(".dslw-node-shape")
        if sc.count() > 0:
            shape_found = True
            in_ok = pg.locator(".dslw-node-shape.in").count() > 0
            out_ok = pg.locator(".dslw-node-shape.out").count() > 0
            samples = [sc.nth(k).inner_text() for k in range(min(sc.count(), 4))]
            print(f"[shape] drills={n_drills} found@drill#{i} tags={sc.count()} in={in_ok} out={out_ok}")
            print("        samples:", samples)
            pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_shapes_drill.png")
            break
        pg.click(".dslw-bc-project")
        pg.wait_for_timeout(300)
    if not shape_found:
        print("!! [shape] no drill container exposes shape tags")

    # —— 卡片选点·局部埋点 ——
    pg.click(".dslw-bc-project")
    pg.wait_for_timeout(300)
    card = pg.locator(".dslw-node").nth(3)
    card.click()
    pg.wait_for_timeout(400)
    tog = pg.locator(".dslw-node-probe-btn").count()
    print("[probe] selected-card toggle buttons =", tog)
    if tog == 0:
        print("!! no probe toggle on selected card"); raise SystemExit
    pg.locator(".dslw-node-probe-btn").click()
    pg.wait_for_timeout(500)
    badge = pg.locator(".dslw-node-probe-badge").count()
    print("[probe] badge after埋 =", badge)

    # 面板里应出现探针控制块 + 运行观测按钮
    panel_probe = pg.locator("#panel .dslw-flowcard >> text=局部探针").count()
    run_btn_panel = pg.locator('#panel [data-probe-run]').count()
    print(f"[probe] panel-probe-block={panel_probe} run-btn(panel)={run_btn_panel}")
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_embeded.png")

    # 运行观测 4 次 → 超阈值触发残留
    for _ in range(4):
        if pg.locator('[data-probe-run]').count():
            pg.locator('[data-probe-run]').first.click()
            pg.wait_for_timeout(350)
        else:
            break
    runs = int(pg.locator("#panel .dslw-flowcard >> text=/已观测/").first.inner_text().replace("已观测", "").replace("次", "").strip() or "0")
    print("[probe] runs after loop =", runs)

    # —— 探针可视化投影：再运行一次，动画周期内抓取数据令牌/标签 + 埋点卡高亮 ——
    if pg.locator('[data-probe-run]').count():
        pg.locator('[data-probe-run]').first.click()
        pg.wait_for_timeout(140)  # 动画窗口内(1600ms)
        fx_dots = pg.locator("#probe-fx .dslw-fx-dot").count()
        fx_tags = pg.locator("#probe-fx .dslw-fx-tag").count()
        probing = pg.locator(".dslw-node.is-probing").count()
        print(f"[probe-fx] dots={fx_dots} tags={fx_tags} probing-glow={probing}")
        pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_fx.png")
    pg.wait_for_timeout(1700)  # 让动画消隐，避免影响后续断言

    # —— 探针管理子视图 ——
    pg.click('.dslw-nav-item[data-nav="probe"]')
    pg.wait_for_timeout(400)
    n_probe_cards = pg.locator("#subview [data-probe-run]").count()  # 每卡一个「运行观测」按钮
    stat_txt = pg.locator("#subview .dslw-sv-stats").inner_text().strip()
    residual_badge = pg.locator("#subview >> text=残留").count()
    print("[probe-view] probe cards =", n_probe_cards)
    print("[probe-view] stats =", stat_txt)
    print("[probe-view] residual marks =", residual_badge)
    # 新增：一键收尾残留按钮 + 真实运行事件行
    batch_btn = pg.locator("#subview [data-probe-remove-residual]").count()
    ev_row = pg.locator("#subview .dslw-sv-ievent").count()
    print("[probe-view] batch-clean button =", batch_btn, "| lastEvent row =", ev_row)
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_probeview.png")

    # —— 运行时契约台账：探针观测自动回写 ——
    #    先看契约导航数（>0 = 静态基线已就绪），再运行观测确认回写证据累加
    pg.click('.dslw-nav-item[data-nav="contract"]')
    pg.wait_for_timeout(400)
    contract_cards = pg.locator("#subview .dslw-sv-issue").count()
    stat_txt = pg.locator("#subview .dslw-sv-stats").inner_text().strip()
    print("[contract] ledger cards =", contract_cards)
    print("[contract] stats =", stat_txt.replace("\n", " / "))
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_contract.png")

    # —— 异常哨兵：注入一条 unexpected 轨迹，复现红角标 + 问题清单置顶「疑似 bug」 ——
    injected = pg.evaluate("!!(window.__dslwContract && window.__dslwContract.seedBugDemo && window.__dslwContract.seedBugDemo())")
    pg.wait_for_timeout(300)
    bug_badges = pg.locator(".dslw-node-bug").count()
    # 回顶层视图(注入的卡在子图里) 计数可能有 0；主要断言问题清单，置顶的第一项应为「疑似 bug」
    pg.click('.dslw-nav-item[data-nav="issues"]')
    pg.wait_for_timeout(300)
    first_issue_tag = pg.locator("#subview .dslw-sv-issue").first.locator(".dslw-badge").inner_text() if pg.locator("#subview .dslw-sv-issue").count() else ""
    bug_issue_count = pg.locator('#subview .dslw-sv-issue >> text=/疑似 bug/').count()
    print(f"[guard] injected={injected} node-bug-badges={bug_badges} first-issue-tag='{first_issue_tag}' bug-issues={bug_issue_count}")
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_guard.png")
    pg.click('.dslw-nav-item[data-nav="sandbox"]')
    pg.wait_for_timeout(300)

    # —— 问题清单应包含「残留探针」 ——
    pg.click('.dslw-nav-item[data-nav="issues"]')
    pg.wait_for_timeout(400)
    resid_issue = pg.locator("#subview >> text=/残留探针|仍未拔除/").count()
    print("[issues] residual issue count =", resid_issue)
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_issues.png")

    # —— 同步记录有埋/拔/观测事件 ——
    pg.click('.dslw-nav-item[data-nav="sync"]')
    pg.wait_for_timeout(300)
    sync_entries = pg.locator("#subview .dslw-sv-sync").count()
    print("[sync] entries =", sync_entries)
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_sync.png")

    # —— 版本历史：运行时契约快照 + 两版差异对比 ——
    pg.click('.dslw-nav-item[data-nav="history"]')
    pg.wait_for_timeout(300)
    v_before = pg.locator("#subview .dslw-sv-ver").count()
    # 先注入一条疑似 bug 变更（让两版契约产生可对比差异），再快照 v2
    pg.evaluate("window.__dslwContract && window.__dslwContract.seedBugDemo ? window.__dslwContract.seedBugDemo() : false")
    pg.wait_for_timeout(200)
    pg.locator("#sv-snap").first.click()
    pg.wait_for_timeout(400)
    v_after = pg.locator("#subview .dslw-sv-ver").count()
    snaps = pg.locator("#sv-cmp-a option, #sv-cmp-b option").count()
    # 点「对比」，断言差异面板产出统计与疑bug项
    pg.locator("#sv-cmp-btn").click()
    pg.wait_for_timeout(300)
    diff_stats = pg.locator("#sv-cmp-out .dslw-sv-stats").inner_text().replace("\n", " / ") if pg.locator("#sv-cmp-out .dslw-sv-stats").count() else ""
    diff_rows = pg.locator("#sv-cmp-out .dslv-issue, #sv-cmp-out .dslw-sv-issue").count()
    print(f"[history] versions before={v_before} after={v_after} compare-select-options={snaps}")
    print(f"[history-diff] stats='{diff_stats}' rows={diff_rows}")
    pg.screenshot(path="d:/project_develop/dsl-workbench/scripts/_p_history_diff.png")

    print("done")