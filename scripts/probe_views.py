"""打印完整视图树结构"""
from playwright.sync_api import sync_playwright
import json

EVAL = """() => {
  const s = window.__dslwContract?.state;
  const root = s?.project?.root;
  if (!root) return {err:'no root'};
  const out = [];
  const walk = (v, d) => {
    const es = v.edges || [];
    const ns = v.nodes || [];
    const flowIso = ns.filter(n => !es.some(e => (e.kind==='flow'||e.kind==='cross') && (e.from===n.id || e.to===n.id))).length;
    out.push({pad: '  '.repeat(d), id: v.id, label: v.label, n: ns.length, e: es.length, kinds: [...new Set(es.map(x=>x.kind))].join(','), flowIso});
    ns.forEach(n => { if (n.children) walk(n.children, d+1); });
  };
  walk(root, 0);
  return out;
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    out = page.evaluate(EVAL)
    b.close()
    print(json.dumps(out, ensure_ascii=False, indent=2))
