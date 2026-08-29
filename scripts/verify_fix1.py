"""验收：①便签工具栏默认隐藏，点「批注层」才显示；②tools 下钻有 7 个真实步骤"""
from playwright.sync_api import sync_playwright
import json

OUT = []
with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1500, "height": 900})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1500)
    page.wait_for_selector(".dslw-node", timeout=8000)

    toolbar = page.locator(".dslw-note-toolbar")
    OUT.append({"toolbar_hidden_by_default": not toolbar.is_visible()})
    page.screenshot(path="/tmp/fix1_toolbar_hidden.png", full_page=True)

    # 点批注层开关 → 工具栏应出现
    page.click("#note-toggle")
    page.wait_for_timeout(400)
    OUT.append({"toolbar_shown_after_toggle": toolbar.is_visible()})
    page.screenshot(path="/tmp/fix1_toolbar_shown.png", full_page=True)

    # 退出批注层 → 工具栏再隐藏
    page.click("#note-toggle")
    page.wait_for_timeout(300)
    OUT.append({"toolbar_hidden_after_exit": not toolbar.is_visible()})

    # —— 四层下钻：tools 应有 7 个步骤 ——
    drill = page.locator(".dslw-node-drill").first
    drill.click(); page.wait_for_timeout(700)   # L1→L2
    # 找 tools 卡并下钻
    tools_card = page.locator(".dslw-node:has-text('tools')").first
    tools_drill = tools_card.locator(".dslw-node-drill")
    if tools_drill.count() == 0:
        OUT.append("tools L2 drill missing")
    else:
        tools_drill.click(); page.wait_for_timeout(800)  # L2→L3 tools 步骤
        step_labels = page.locator(".dslw-node").evaluate_all("els => els.map(e => e.querySelector('.dslw-node-title')?.textContent?.trim())")
        OUT.append({"tools_step_count": len(step_labels), "tools_steps": step_labels})
        page.screenshot(path="/tmp/fix1_tools_steps.png", full_page=True)

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
