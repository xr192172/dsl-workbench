"""修复验收截图：L1→L2→L3→L4 逐层下钻，截取视图 + 问题清单"""
from playwright.sync_api import sync_playwright
import json, os

os.makedirs("shots", exist_ok=True)

DUMP = """() => {
  const s = window.__dslwContract?.state;
  const v = s?.stack?.[s.stack.length-1];
  return { viewId: v?.id, label: v?.label, nodes: v?.nodes?.length, edges: v?.edges?.length,
           showEdges: !!v?.showEdges, breadcrumb: (s?.crumbs||[]).map(c=>c.label).join(' > ') };
}"""

DRILL = """(fi) => {
  const s = window.__dslwContract.state;
  const v = s.stack[s.stack.length-1];
  const n = v.nodes[fi];
  if (!n) return { ok: false, reason: 'no node' };
  const el = document.querySelector('.dslw-node[data-id="' + n.id + '"]');
  if (!el) return { ok: false, reason: 'no el' };
  const drill = el.querySelector('.dslw-node-drill');
  if (drill) { drill.click(); return { ok: true, via: 'drill' }; }
  el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return { ok: true, via: 'dblclick' };
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1680, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    log = {}
    log["L1"] = page.evaluate(DUMP)
    page.screenshot(path="shots/verify_L1_root.png", full_page=True)

    # L1 -> L2：drill 第一个节点
    r = page.evaluate(DRILL, 0)
    page.wait_for_timeout(1500)
    log["L2"] = page.evaluate(DUMP)
    page.screenshot(path="shots/verify_L2_features.png", full_page=True)

    # L2 -> L3：drill 第一个功能卡
    r = page.evaluate(DRILL, 0)
    page.wait_for_timeout(1500)
    log["L3"] = page.evaluate(DUMP)
    page.screenshot(path="shots/verify_L3_steps.png", full_page=True)

    # L3 -> L4：drill 第一个步骤
    r = page.evaluate(DRILL, 0)
    page.wait_for_timeout(1500)
    log["L4"] = page.evaluate(DUMP)
    page.screenshot(path="shots/verify_L4_files.png", full_page=True)

    # 问题清单
    page.evaluate("""() => { document.querySelector('.dslw-nav-item[data-nav="issues"]')?.click(); }""")
    page.wait_for_timeout(800)
    issues = page.evaluate("""() => {
      const count = document.querySelector('.dslw-sv-count')?.textContent?.trim() || 'N/A';
      const items = [...document.querySelectorAll('.dslw-sv-issue')].map(e => {
        const tag = e.querySelector('.dslw-badge')?.textContent?.trim() || '?';
        const title = e.querySelector('.dslw-sv-ititle')?.textContent?.trim() || '';
        return { tag, title };
      });
      return { count, items };
    }""")
    page.screenshot(path="shots/verify_issues.png", full_page=True)
    log["ISSUES"] = issues

    b.close()
    print(json.dumps(log, ensure_ascii=False, indent=2))
