"""定位问题清单残留：遍历所有视图（含 L1/L2/L3/L4），找出每个视图的孤立节点 + 未投影出/入边提示来源"""
from playwright.sync_api import sync_playwright
import json

SCAN_JS = """() => {
  const s = window.__dslwContract?.state;
  if (!s?.project?.root) return { err: 'no project root' };
  const walk = (v, depth, out) => {
    if (!v) return;
    const ns = v.nodes || [];
    const es = v.edges || [];
    const inc = new Set();
    const outg = new Set();
    es.forEach(e => { inc.add(e.to); outg.add(e.from); });
    const isolated = ns.filter(n => !inc.has(n.id) && !outg.has(n.id)).map(n => ({ id: n.id, label: n.label, role: n.role }));
    const noPins = ns.filter(n => (!n.pins?.in?.length) && (!n.pins?.out?.length)).map(n => n.label);
    if (isolated.length || (depth <= 2 && noPins.length)) {
      out.push({ id: v.id, label: v.label, depth, layout: v.layout, isolated, noPins });
    }
    ns.forEach(n => { if (n.children) walk(n.children, depth + 1, out); });
  };
  const out = [];
  walk(s.project.root, 0, out);
  return out;
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    res = page.evaluate(SCAN_JS)
    b.close()
    print(json.dumps(res, ensure_ascii=False, indent=2))
