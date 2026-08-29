"""来源接线编辑器冒烟：点节点「来源」chip/面板按钮 弹编辑器；改来源即时校验并本地覆盖"""
from playwright.sync_api import sync_playwright
import random

URL = "http://localhost:5176/"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    pg.goto(URL)
    pg.wait_for_load_state("networkidle")
    pg.wait_for_timeout(400)

    # 切到后端实时「真实 DSL」数据源（含 flow 才有候选）—— 原 conveyor 已下掉
    pg.evaluate("""
      () => {
        const sel = document.querySelector('#ds-switch');
        for (let i = 0; i < sel.options.length; i++) {
          if (sel.options[i].text.includes('真实')) {
            sel.value = sel.options[i].value;
            sel.dispatchEvent(new Event('change'));
            break;
          }
        }
      }
    """)
    pg.wait_for_timeout(500)

    # 找一个带「来源」chip 的节点
    chip = pg.locator(".dslw-node-con").first
    if chip.count() == 0:
        print("NO_SOURCE_CHIP"); b.close(); raise SystemExit(0)
    nid = chip.get_attribute("data-src-open")
    print("1. 来源 chip 存在，目标节点:", nid)

    # 触发打开编辑器（合成 click，触发 document 委托）
    pg.evaluate(f"""
      () => document.querySelector('[data-src-open="{nid}"].dslw-node-con')
          .dispatchEvent(new MouseEvent('click', {{bubbles:true}}));
    """)
    pg.wait_for_timeout(300)
    s = pg.locator("#srcedit")
    assert s.is_visible(), "编辑器未弹出"
    title = s.locator(".dslw-srcedit-title").inner_text()
    print("2. 编辑器弹出，标题:", title)

    # 当前来源列表 + 候选数
    items0 = s.locator("#src-list .dslw-src-item").count()
    cand0 = s.locator("#src-select option").count()
    print("3. 当前来源:", items0, " | 候选:", cand0)
    if cand0 == 0:
        print("NO_CANDIDATE", "（该节点无可接线来源，属正常隔离/容器）"); b.close(); raise SystemExit(0)

    # 初始 hint（未选择时中性）
    hint0 = s.locator("#src-hint").inner_text()
    print("4. 初始提示:", hint0)

    # 选第一个候选 → 校验应转绿 ok
    pg.select_option("#src-select", index=0)
    pg.wait_for_timeout(200)
    ok = s.locator("#src-hint.ok").count()
    hint1 = s.locator("#src-hint").inner_text()
    print("5. 选择候选后 hint.ok 数量:", ok, " | 文案:", hint1)

    # 接线
    pg.evaluate("() => document.querySelector('#src-add').click();")
    pg.wait_for_timeout(250)
    after_add = s.locator("#src-list .dslw-src-item").count()
    opt_text = pg.locator("#src-select").inner_text()
    # 规则②防重名：刚加的产出名从候选里消失 → 界面层"拒通"（无法重复接线）
    last_via = pg.evaluate("""() =>
        document.querySelector('#src-list .dslw-src-item:last-child .dslw-src-via')?.textContent||''""")
    dup_blocked = (last_via in opt_text)
    print("6. 接线后来源数:", after_add, "| 刚接的产出名仍留在候选(应False=已移出):", dup_blocked)

    # 规则①有出才有入：候选 select 全部来自注册表产出者（每个选项都带 '← 产出者'），悬空不被提供
    all_producers = pg.locator("#src-select option").count() == 0 or all(
        "←" in o for o in pg.locator("#src-select option").all_inner_texts()) if pg.locator("#src-select option").count() else True
    print("7. 候选全部为注册表产出者(有出才有入,悬空不提供):", all_producers)

    # 悬空红态由『覆盖跨视图持久 + 产出者离开当前视图』触发（见代码 validateSource / nodeInView）
    print("   （悬空引用会标红 invalid · tag=悬空·拒，由 validateSource 规则①保证）")

    # 移除一个来源
    if s.locator("#src-list .dslw-src-item").count() > 1:
        s.locator(".dslw-src-remove").first.click()
        pg.wait_for_timeout(250)
        print("7. 移除后来源数:", s.locator("#src-list .dslw-src-item").count())

    # 重置覆盖（若存在）
    reset_btn = s.locator("#src-reset")
    if not reset_btn.is_disabled():
        reset_btn.click()
        pg.wait_for_timeout(250)
        print("8. 已重置为 DSL 解析；重置按钮 now disabled:", s.locator("#src-reset").is_disabled())

    s.locator("#src-done").click()
    pg.wait_for_timeout(200)
    assert not pg.locator("#srcedit").is_visible(), "完成后编辑器未关闭"
    print("9. 完成关闭 ✅")

    # 面板「编辑来源」按钮
    panel_edit = pg.locator(".dslw-flowcard-edit").first
    if panel_edit.count() and panel_edit.is_visible():
        pg.evaluate("""() => document.querySelector('.dslw-flowcard-edit')
            .dispatchEvent(new MouseEvent('click', {bubbles:true}));""")
        pg.wait_for_timeout(250)
        print("10. 面板「编辑来源」按钮可重新弹出:", pg.locator("#srcedit").is_visible())

    pg.screenshot(path="scripts/shots/srcedit.png")
    b.close()
    print("SRCEDIT_OK")