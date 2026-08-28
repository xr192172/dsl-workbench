from playwright.sync_api import sync_playwright
import urllib.request, json, time

URL = "http://localhost:5173/"
API = "http://127.0.0.1:8123"
FEATURE = "death-source-fixture"
OLD = "index.ts \u00b7 0 APIs"
NEW = "index.ts \u00b7 2 APIs"
PRODUCER = "file_src_index_ts"


def dsl_label():
    with urllib.request.urlopen(API + "/api/feature-dsl?feature=" + FEATURE, timeout=10) as r:
        d = json.load(r)
    for node in d["geometry"]["nodes"]:
        if node["id"] == PRODUCER:
            return node["label"]
    return None


def wait_backend_label(expect, timeout=12000):
    deadline = time.time() + timeout / 1000
    while time.time() < deadline:
        if dsl_label() == expect:
            return True
        time.sleep(0.3)
    return False


def wait_for(page, expr, timeout=12000):
    deadline = time.time() + timeout / 1000
    while time.time() < deadline:
        if page.evaluate(expr):
            return True
        page.wait_for_timeout(250)
    return False


def registry_open(page):
    return page.evaluate("() => !!document.querySelector('#registry.is-open')")


def ensure_registry(page):
    if not registry_open(page):
        page.click("#registry-trigger")
        page.wait_for_timeout(350)


def open_ref_graph(page):
    # 引用图谱已开（重命名表单在）则复用，避免对「收起」态按钮二次点击反而关闭
    if page.locator("#ref-rename-input").count() > 0:
        return
    ensure_registry(page)
    refBtn = page.locator('.dslw-regname-ref[data-ref="' + PRODUCER + '"]')
    if refBtn.count() == 0:
        refBtn = page.locator(".dslw-regname-ref").first
    refBtn.first.click()
    page.wait_for_timeout(400)
    assert page.locator("#ref-rename-input").count() > 0, "引用面板缺重命名表单"


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(URL)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(1200)

    # Phase 0 · 真实后端连接
    live = page.evaluate("() => window.__dslwLive || null")
    print("LIVE:", live)
    assert live and live.get("connected"), "未连接真实后端"
    print("Hook ready:", page.evaluate("() => !!window.__dslwRef"))
    print("BACKEND initial label:", dsl_label())
    assert dsl_label() == OLD, "初始 DSL 数据名非预期"

    # Phase 1 · 钻入 dir_src 子图（注册表数据名来自该子图的 flow 边）
    drill = page.locator('.dslw-node-drill[data-drill="dir_src"]')
    assert drill.count() > 0, "找不到 dir_src 钻取按钮"
    drill.first.click()
    page.wait_for_timeout(600)
    names = page.evaluate("() => window.__dslwRef.state.reg.names.map(d => ({key:d.key, name:d.name, cons:d.consumers.length}))")
    print("REG names after drill:", names)
    assert any(n["key"] == PRODUCER for n in names), "注册表缺少目标数据名"

    # Phase 2 · 打开引用图谱面板（含重命名表单）
    open_ref_graph(page)
    print("PANEL title:", page.locator("#panel .dslw-panel-title").inner_text().strip())
    inp = page.locator("#ref-rename-input")
    print("rename input value:", inp.input_value())
    assert inp.input_value() == OLD, "重命名输入框初值非旧名"

    # Phase 3 · 提交重命名提案（干跑影响面）
    inp.fill(NEW)
    page.click("#ref-rename-submit")
    ok = wait_for(page, "() => !!document.querySelector('.dslw-ref-rename-proposal')")
    print("proposal shown:", ok)
    assert ok, "重命名提案未出现"
    proposal = page.locator(".dslw-ref-rename-proposal").inner_text().replace("\n", " | ")
    print("PROPOSAL:", proposal[:200])
    assert "1 定义" in proposal, "影响面缺定义计数"
    page.screenshot(path="p3_propose.png", full_page=False)

    # Phase 4 · 通过审批 → 回写 DSL → 以后端为准轮询验证
    page.click("[data-rename-approve]")
    ok = wait_backend_label(NEW)
    print("approve backend synced:", ok, "| label:", dsl_label())
    assert ok, "审批后 DSL 未回写新名"
    page.screenshot(path="p3_approved.png", full_page=False)

    # Phase 5 · 重载后重新钻取 → 注册表应显示新数据名（全图谱同步）
    page.wait_for_timeout(800)
    drill = page.locator('.dslw-node-drill[data-drill="dir_src"]')
    if drill.count() > 0:
        drill.first.click()
        page.wait_for_timeout(500)
    ensure_registry(page)
    names2 = page.evaluate("() => window.__dslwRef.state.reg.names.map(d => ({key:d.key, name:d.name, cons:d.consumers.length}))")
    print("REG names after rename:", names2)
    assert any(n["name"] == NEW for n in names2), "注册表未同步到新数据名"
    page.screenshot(path="p3_synced.png", full_page=False)

    # Phase 6 · 驳回路径：再提一次改名回旧名 → 驳回 → 后端不变
    open_ref_graph(page)
    inp = page.locator("#ref-rename-input")
    inp.fill(OLD)
    page.click("#ref-rename-submit")
    ok = wait_for(page, "() => !!document.querySelector('.dslw-ref-rename-proposal')")
    print("re-proposal shown:", ok)
    assert ok, "回改提案未出现"
    page.click("[data-rename-reject]")
    ok = wait_for(page, "() => (document.querySelector('#ref-rename-result')?.innerText||'').includes('已驳回')")
    print("reject msg:", page.locator("#ref-rename-result").inner_text().strip()[:120] if ok else "TIMEOUT")
    assert ok, "驳回后未见驳回消息"
    time.sleep(0.8)
    print("BACKEND label after reject:", dsl_label())
    assert dsl_label() == NEW, "驳回后 DSL 被误改"
    page.screenshot(path="p3_rejected.png", full_page=False)

    # Phase 7 · 恢复现场：把名字改回原值（再次通过审批），保持 fixture 干净
    open_ref_graph(page)
    inp = page.locator("#ref-rename-input")
    inp.fill(OLD)
    page.click("#ref-rename-submit")
    wait_for(page, "() => !!document.querySelector('.dslw-ref-rename-proposal')")
    page.click("[data-rename-approve]")
    ok = wait_backend_label(OLD)
    print("restore backend synced:", ok, "| label:", dsl_label())
    assert ok, "恢复失败"
    page.screenshot(path="p3_restored.png", full_page=False)

    print("CONSOLE ERRORS:", errors if errors else "none")
    browser.close()
    print("VERIFY_P3 PASS")
