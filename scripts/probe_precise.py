"""精确探针：正确下钻到 L3 步骤视图 / L4 文件视图，检查孤立、漏步角标、连线"""
from playwright.sync_api import sync_playwright
import json

DUMP = """() => {
  const s = window.__dslwContract?.state;
  if (!s) return { err: 'no state' };
  const v = s.stack?.[s.stack.length - 1];
  if (!v) return { err: 'no view' };
  return {
    viewId: v.id, label: v.label, layout: v.layout, showEdges: !!v.showEdges,
    layoutTemplate: s.layoutTemplate,
    nodeCount: v.nodes.length, edgeCount: v.edges.length,
    gapBadges: v.nodes.reduce((a,n)=>a+(n.gaps?n.gaps.length:0),0),
    crumbs: (s.crumbs||[]).map(c=>c.label).join(' > '),
    edges: v.edges.map(e=>({id:e.id, from:e.from.split(':').pop(), to:e.to.split(':').pop(), label:e.label, light:!!e.light})),
    nodes: v.nodes.map(n=>({id:n.id.split(':').pop(), label:n.label, status:n.status, gaps:n.gaps?n.gaps.length:0})),
  };
}"""

DRLL = """(fi) => {
  const s = window.__dslwContract.state;
  const v = s.stack[s.stack.length-1];
  const n = v.nodes[fi];
  const el = document.querySelector('.dslw-node[data-id="' + n.id + '"]');
  if (!el) return 'noel';
  const drill = el.querySelector('.dslw-node-drill');
  if (drill) { drill.click(); return 'drill'; }
  el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return 'dbl';
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    OUT = {}

    # L1 -> L2
    page.evaluate(DRLL, 0)
    page.wait_for_timeout(1500)
    OUT["L2"] = page.evaluate(DUMP)

    # L2 -> L3 (第0个功能)
    r = page.evaluate(DRLL, 0)
    page.wait_for_timeout(1500)
    l3 = page.evaluate(DUMP)
    OUT["L3_enter"] = {"click": r, "state": l3}
    page.screenshot(path="shots/precise_L3.png", full_page=True)
    OUT["L3_dom"] = {
        "nodes": page.locator(".dslw-node").count(),
        "paths": page.locator(".dslw-connections path").count(),
        "gapbadges": page.locator(".dslw-node-gapbadge").count(),
        "classes": page.evaluate("""() => [...document.querySelectorAll('.dslw-connections path')].map(e=>e.getAttribute('class')).filter(Boolean)"""),
        "status_marks": page.evaluate("""() => [...document.querySelectorAll('.dslw-node-status-mark')].map(e=>e.textContent?.trim()||e.className)"""),
    }

    # L3 -> L4 (第0个步骤)
    r2 = page.evaluate(DRLL, 0)
    page.wait_for_timeout(1500)
    l4 = page.evaluate(DUMP)
    OUT["L4_enter"] = {"click": r2, "state": l4}
    page.screenshot(path="shots/precise_L4.png", full_page=True)
    OUT["L4_dom"] = {
        "nodes": page.locator(".dslw-node").count(),
        "paths": page.locator(".dslw-connections path").count(),
        "gapbadges": page.locator(".dslw-node-gapbadge").count(),
        "classes": page.evaluate("""() => [...document.querySelectorAll('.dslw-connections path')].map(e=>e.getAttribute('class')).filter(Boolean)"""),
    }

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
