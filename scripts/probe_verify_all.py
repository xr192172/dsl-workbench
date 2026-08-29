"""验证修复：遍历 nav 项目完整视图树，统计 L3 步骤视图 + L4 文件视图的孤立节点/连线/疑漏步/问题清单"""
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
    const isolated = ns.filter(n => !inc.has(n.id) && !outg.has(n.id)).map(n => n.label);
    const isL3 = String(v.id).endsWith(':steps');
    const isL4 = String(v.id).endsWith(':files');
    if (isL3 || isL4) {
      const gapSteps = ns.filter(n => (n.gaps || []).length > 0).map(n => ({ label: n.label, gaps: n.gaps.map(g => g.msg) }));
      out.push({
        level: isL3 ? 'L3' : 'L4',
        id: v.id, label: v.label, layout: v.layout, showEdges: !!v.showEdges,
        nodes: ns.length, edges: es.length,
        isolated, isolatedCount: isolated.length,
        gapBadges: ns.reduce((a, n) => a + (n.gaps || []).length, 0),
        gapSteps,
        edgeKinds: es.reduce((m, e) => { m[e.kind + (e.light ? ':light' : '')] = (m[e.kind + (e.light ? ':light' : '')] || 0) + 1; return m; }, {}),
      });
    }
    ns.forEach(n => { if (n.children) walk(n.children, depth + 1, out); });
  };
  const out = [];
  walk(s.project.root, 0, out);
  const l3 = out.filter(x => x.level === 'L3');
  const l4 = out.filter(x => x.level === 'L4');
  return {
    project: s.project.id,
    totalViews: out.length,
    l3Count: l3.length, l4Count: l4.length,
    l3IsolatedViews: l3.filter(v => v.isolatedCount > 0).length,
    l3IsolatedNodes: l3.reduce((a, v) => a + v.isolatedCount, 0),
    l4IsolatedViews: l4.filter(v => v.isolatedCount > 0).length,
    l4IsolatedNodes: l4.reduce((a, v) => a + v.isolatedCount, 0),
    l3GapViews: l3.filter(v => v.gapBadges > 0).length,
    l3GapBadges: l3.reduce((a, v) => a + v.gapBadges, 0),
    l3NoEdges: l3.filter(v => v.edges === 0).length,
    l4NoEdges: l4.filter(v => v.edges === 0).length,
    views: out,
  };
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
