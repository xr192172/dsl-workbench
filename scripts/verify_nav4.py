"""四层下钻导航验收：L1 软件介绍 → L2 功能介绍 → L3 实现路径 → L4 文件"""
from playwright.sync_api import sync_playwright
import json

OUT = []

def shot(page, name):
    page.screenshot(path=f"/tmp/nav4_{name}.png", full_page=True)

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1500, "height": 900})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1500)

    def nodes():
        return page.locator(".dslw-node").count()

    def labels():
        return page.locator(".dslw-node-title").all_inner_texts()

    def crumbs():
        return page.locator("#breadcrumb").inner_text()

    # L1 根层
    try:
        page.wait_for_selector(".dslw-node", timeout=8000)
    except Exception as e:
        OUT.append("L1 FAIL: no node rendered")
        shot(page, "L1_error")
        b.close()
        print(json.dumps(OUT, ensure_ascii=False))
        raise SystemExit(1)
    OUT.append({"L1_count": nodes(), "labels": labels(), "crumbs": crumbs()})
    shot(page, "L1_intro")

    # 下钻 L1 → L2（点介绍卡的下钻按钮）
    drill = page.locator(".dslw-node-drill").first
    if drill.count() == 0:
        OUT.append("L2 FAIL: no drill button on intro card")
    else:
        drill.click()
        page.wait_for_timeout(800)
        OUT.append({"L2_count": nodes(), "labels": labels(), "crumbs": crumbs()})
        shot(page, "L2_features")

    # 下钻 L2 → L3（点第一个功能的下钻按钮）
    drill = page.locator(".dslw-node-drill").first
    if drill.count() == 0:
        OUT.append("L3 FAIL: no drill button on feature card")
    else:
        drill.click()
        page.wait_for_timeout(800)
        OUT.append({"L3_count": nodes(), "labels": labels(), "crumbs": crumbs()})
        shot(page, "L3_steps")

    # 下钻 L3 → L4（点第一个步骤的下钻按钮）
    drill = page.locator(".dslw-node-drill").first
    if drill.count() == 0:
        OUT.append("L4 FAIL: no drill button on step card (no files)")
    else:
        drill.click()
        page.wait_for_timeout(800)
        OUT.append({"L4_count": nodes(), "labels": labels(), "crumbs": crumbs()})
        shot(page, "L4_files")

    # L4 是叶子：不应再有下钻按钮
    l4drill = page.locator(".dslw-node-drill").count()
    OUT.append({"L4_leaf_no_more_drill": l4drill == 0, "l4_drill_buttons": l4drill})

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
