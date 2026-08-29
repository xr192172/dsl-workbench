"""DOM 探针：检查 L3/L4 实际渲染的连线 —— 每节点连接数 + light 边样式 + path 数量"""
from playwright.sync_api import sync_playwright
import json

DUMP = """() => {
  const s = window.__dslwContract?.state;
  const v = s?.stack?.[s.stack.length-1];
  if (!v) return { err: 'no view' };
  const es = v.edges || [];
  const ns = v.nodes || [];
  const inc = new Set(), outg = new Set();
  es.forEach(e => { inc.add(e.to); outg.add(e.from); });
  const nodeConn = ns.map(n => ({ label: n.label, inEdges: es.filter(e=>e.to===n.id).map(e=>e.label+'/'+(e.light?'L':'F')), outEdges: es.filter(e=>e.from===n.id).map(e=>e.label+'/'+(e.light?'L':'F')) }));
  // DOM 渲染统计
  const domPaths = document.querySelectorAll('.dslw-connections path').length;
  const domClasses = [...document.querySelectorAll('.dslw-connections path')].map(e => e.getAttribute('class') || '');
  const domLabels = [...document.querySelectorAll('.dslw-edge-label')].map(e => e.textContent?.trim());
  // light 边 CSS
  const styles = {};
  ['conn-seq','conn-light','conn-flow','conn-edge'].forEach(c => {
    const el = document.querySelector('.' + c);
    if (el) {
      const cs = getComputedStyle(el);
      styles[c] = { stroke: cs.stroke, opacity: cs.opacity, strokeWidth: cs.strokeWidth, dash: cs.strokeDasharray };
    }
  });
  const styleSheet = [...document.styleSheets].flatMap(sh => { try { return [...sh.cssRules]; } catch { return []; } })
    .filter(r => r.selectorText && (r.selectorText.includes('conn-seq') || r.selectorText.includes('conn-light')))
    .map(r => r.selectorText + ' { ' + r.style.cssText + ' }');
  return {
    viewId: v.id, nodes: ns.length, edges: es.length,
    nodeConn,
    domPaths, domClasses, domLabels,
    edgeStyles: styles,
    cssRules: styleSheet.slice(0, 20),
  };
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1680, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)

    DRILL = """(fi) => {
      const s = window.__dslwContract.state;
      const v = s.stack[s.stack.length-1];
      const n = v.nodes[fi];
      const el = document.querySelector('.dslw-node[data-id="' + n.id + '"]');
      const drill = el?.querySelector('.dslw-node-drill');
      if (drill) { drill.click(); return 'drill'; }
      el?.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
      return 'dblclick';
    }"""
    page.evaluate(DRILL, 0)  # L1 -> L2
    page.wait_for_timeout(1500)
    page.evaluate(DRILL, 0)  # L2 -> L3
    page.wait_for_timeout(1500)
    l3 = page.evaluate(DUMP)
    page.evaluate(DRILL, 0)  # L3 -> L4
    page.wait_for_timeout(1500)
    l4 = page.evaluate(DUMP)
    b.close()
    print("=== L3 ===")
    print(json.dumps(l3, ensure_ascii=False, indent=2))
    print("=== L4 ===")
    print(json.dumps(l4, ensure_ascii=False, indent=2))
