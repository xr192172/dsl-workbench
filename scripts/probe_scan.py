"""全量扫描：遍历每个功能的 L3 步骤视图 + 首个步骤的 L4 文件视图，
   统计孤立节点 / 疑漏步角标 / 连线，并抓取问题清单总数。"""
from playwright.sync_api import sync_playwright
import json

SCAN = """() => {
  const s = window.__dslwContract?.state;
  if (!s) return { err: 'no state' };
  const v = s.stack?.[s.stack.length - 1];
  if (!v) return { err: 'no view' };
  const isolated = v.nodes.filter(n => !v.edges.some(e => e.from===n.id || e.to===n.id)).map(n=>n.label);
  return {
    viewId: v.id, label: v.label, layout: v.layout,
    nodeCount: v.nodes.length, edgeCount: v.edges.length,
    gapBadges: v.nodes.reduce((a,n)=>a+(n.gaps?n.gaps.length:0),0),
    gapSteps: v.nodes.filter(n=>n.gaps&&n.gaps.length).map(n=>n.label),
    isolated,
    edges: v.edges.map(e=>({from:e.from.split(':').pop(), to:e.to.split(':').pop(), label:e.label, light:!!e.light})),
  };
}"""

DRLL = """(fi) => {
  const s = window.__dslwContract.state;
  const v = s.stack[s.stack.length-1];
  const n = v.nodes[fi];
  if (!n) return 'noNode';
  const el = document.querySelector('.dslw-node[data-id="' + n.id + '"]');
  if (!el) return 'noel';
  const drill = el.querySelector('.dslw-node-drill');
  if (drill) { drill.click(); return 'drill'; }
  el.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  return 'dbl';
}"""

BACKROOT = """() => {
  const bc = document.querySelector('.dslw-bc-project');
  if (bc) { bc.click(); return 'bc'; }
  return 'nobc';
}"""

ISSUES = """() => {
  const t = [...document.querySelectorAll('.dslw-accordion-title')]
    .map(e => e.textContent.trim()).find(x => x.includes('问题清单'));
  return t || '';
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    OUT = {"issues": "", "features": []}

    OUT["issues"] = page.evaluate(ISSUES)

    # L1 -> L2
    page.evaluate(DRLL, 0)
    page.wait_for_timeout(1200)
    l2 = page.evaluate(SCAN)
    OUT["L2"] = l2
    nFeat = l2["nodeCount"]

    for fi in range(nFeat):
        if fi > 0:
            page.evaluate(BACKROOT)
            page.wait_for_timeout(800)
            page.evaluate(DRLL, 0)  # L1 -> L2
            page.wait_for_timeout(1000)
        r = page.evaluate(DRLL, fi)  # L2 -> L3
        page.wait_for_timeout(1200)
        l3 = page.evaluate(SCAN)
        feat = {"fi": fi, "label": l3.get("label"), "l3": l3, "l4": None}
        # 仅当 L3 是步骤视图时才下钻首个步骤看 L4
        if l3.get("label", "").startswith("实现路径") and l3.get("nodeCount", 0) > 0:
            r2 = page.evaluate(DRLL, 0)  # L3 -> L4
            page.wait_for_timeout(1200)
            feat["l4"] = page.evaluate(SCAN)
            feat["l4_click"] = r2
        OUT["features"].append(feat)
        # 回到 L2（供下一轮 fi+1 重新下钻）
        page.evaluate(BACKROOT)
        page.wait_for_timeout(800)
        page.evaluate(DRLL, 0)
        page.wait_for_timeout(1000)

    b.close()
    print(json.dumps(OUT, ensure_ascii=False, indent=2))
