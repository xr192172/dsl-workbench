"""临时探针 v2：读 window.__dslwContract.state 直接看当前视图结构 + 渲染 DOM 统计"""
from playwright.sync_api import sync_playwright
import json

DUMP_JS = """() => {
  const s = window.__dslwContract?.state;
  if (!s) return { err: 'no state' };
  const v = s.stack?.[s.stack.length - 1];
  if (!v) return { err: 'no view', stack: (s.stack||[]).map(x=>x.id) };
  const nodes = v.nodes.map(n => ({
    id: n.id, label: n.label, role: n.role, status: n.status,
    gaps: n.gaps ? n.gaps.length : 0,
    pins: n.pins ? {in:(n.pins.in||[]).length, out:(n.pins.out||[]).length} : null,
    hasPos: !!n.hasPos, x: Math.round(n.x), y: Math.round(n.y),
    subView: n.children ? {nodes:n.children.nodes.length, edges:n.children.edges.length, showEdges:!!n.children.showEdges} : null,
  }));
  const edges = v.edges.map(e => ({id:e.id, from:e.from, to:e.to, label:e.label, kind:e.kind, light:!!e.light}));
  return {
    viewId: v.id, label: v.label, layout: v.layout, showEdges: !!v.showEdges,
    layoutTemplate: s.layoutTemplate,
    nodeCount: nodes.length, edgeCount: edges.length,
    gapBadges: nodes.reduce((a,n)=>a+n.gaps,0),
    nodes, edges,
    breadcrumb: (s.crumbs||[]).map(c=>c.label).join(' > '),
  };
}"""

DRILL_JS = """(fi) => {
  const s = window.__dslwContract.state;
  const v = s.stack[s.stack.length-1];
  const n = v.nodes[fi];
  if (!n) return false;
  const el = document.querySelector('.dslw-node[data-id="' + n.id + '"]');
  if (!el) return false;
  const drill = el.querySelector('.dslw-node-drill');
  if (drill) { drill.click(); return true; }
  el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return true;
}"""

BACK_JS = """() => {
  const s = window.__dslwContract.state;
  if (s.stack.length > 1) { s.stack.pop(); }
  if (s.crumbs.length > 0) { s.crumbs.pop(); }
  return s.stack.length;
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)

    def shot(name):
        page.screenshot(path=f"shots/probe_{name}.png", full_page=True)

    OUT = {}
    page.wait_for_selector(".dslw-node", timeout=10000)
    OUT["L1_state"] = page.evaluate(DUMP_JS)

    # L1 -> L2
    page.evaluate("(fi) => { const s=window.__dslwContract.state; const v=s.stack[s.stack.length-1]; const n=v.nodes[0]; const el=document.querySelector('.dslw-node[data-id=\"'+n.id+'\"]'); const drill=el.querySelector('.dslw-node-drill'); if(drill) drill.click(); }", 0)
    page.wait_for_timeout(1500)
    OUT["L2_state"] = page.evaluate(DUMP_JS)
    shot("L2b")

    # 遍历 L2 功能卡 -> L3 统计
    s2 = page.evaluate(DUMP_JS)
    nfeat = s2.get("nodeCount", 0)
    l3 = []
    for fi in range(min(nfeat, 24)):
        ok = page.evaluate(DRILL_JS, fi)
        page.wait_for_timeout(1200)
        st = page.evaluate(DUMP_JS)
        if st.get("viewId", "").endswith(":steps"):
            l3.append({"feature": st.get("label"), "nodes": st["nodeCount"], "edges": st["edgeCount"],
                       "showEdges": st["showEdges"], "gapBadges": st["gapBadges"], "layoutTemplate": st["layoutTemplate"]})
            if len(l3) <= 2:
                shot(f"L3_{fi}")
                OUT[f"L3_sample_{fi}"] = {"edges": st["edges"][:8]}
            page.evaluate(BACK_JS)
        else:
            l3.append({"note": st.get("viewId") or st.get("err")})
        page.wait_for_timeout(700)
    OUT["L3_stats"] = l3

    # 进第一个有 steps 的 L3，再下钻 L4
    page.evaluate(DRILL_JS, 0)
    page.wait_for_timeout(1500)
    OUT["L3_first"] = page.evaluate(DUMP_JS)
    shot("L3_first")
    page.evaluate(DRILL_JS, 0)
    page.wait_for_timeout(1500)
    OUT["L4_first"] = page.evaluate(DUMP_JS)
    shot("L4_first")
    OUT["L4_dom"] = {
        "nodes": page.locator(".dslw-node").count(),
        "paths": page.locator(".dslw-connections path").count(),
        "gapbadges": page.locator(".dslw-node-gapbadge").count(),
        "conn_classes": page.evaluate("""() => [...document.querySelectorAll('.dslw-connections path')].map(e => e.getAttribute('class'))"""),
    }

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
