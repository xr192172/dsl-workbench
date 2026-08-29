"""全量扫描：每个 L3 步骤视图 / L4 文件视图的孤立节点、疑漏步角标、连线情况"""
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
    // 孤立：无任何边（含顺序承接边）触及的节点
    const iso = ns.filter(n => !es.some(e => (e.from===n.id || e.to===n.id))).length;
    const gaps = ns.reduce((a,n)=>a+(n.gaps?n.gaps.length:0),0);
    out.push({d, id: v.id, label: v.label, n: ns.length, e: es.length, light: es.filter(x=>x.light).length, iso, gaps});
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

    # 汇总
    l3 = [v for v in out if ':steps' in v['id']]
    l4 = [v for v in out if ':files' in v['id']]
    l3_iso = [v for v in l3 if v['iso']>0]
    l4_iso = [v for v in l4 if v['iso']>0]
    l3_gap = [v for v in l3 if v['gaps']>0]
    print('== 汇总 ==')
    print(f'L3 步骤视图: {len(l3)} 个, 有孤立步骤的 {len(l3_iso)} 个, 有疑漏步角标的 {len(l3_gap)} 个')
    print(f'L4 文件视图: {len(l4)} 个, 有孤立文件的 {len(l4_iso)} 个')
    print(f'孤立 L3 节点总数: {sum(v["iso"] for v in l3_iso)}, 孤立 L4 节点总数: {sum(v["iso"] for v in l4_iso)}')
    print(f'疑漏步角标总数: {sum(v["gaps"] for v in l3_gap)}')
    print('== 有孤立的 L3 ==')
    for v in l3_iso: print(f'  {v["id"]} n={v["n"]} iso={v["iso"]} e={v["e"]}')
    print('== 有孤立的 L4 (前 30) ==')
    for v in l4_iso[:30]: print(f'  {v["id"]} n={v["n"]} iso={v["iso"]} e={v["e"]} light={v["light"]}')
    print('== 有疑漏步角标的 L3 ==')
    for v in l3_gap: print(f'  {v["id"]} gaps={v["gaps"]}')
