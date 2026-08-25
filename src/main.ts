/* ============================================================
   main —— IR 驱动的通用渲染器
   前端只面对 IR：任意来源(人工审定骨架 / design-canvas DSL)都经
   normalize 归一化到 IR，再由这里的渲染器绘制。
   · 顶层(root) → 子图递归(children) 实现"细分展开顶层"
   · 数据源切换、面包屑回退、分层视图、代码/IO 面板
   ============================================================ */
import './styles/app.css';
import { createIcons } from 'lucide';
import type {
  IRNode, IREdge, IRPanel, IRProject, IRView, IRStatus, IRParam,
} from './ir/types';
import { sources } from './data/sources';
import { buildRegistry, inSources } from './registry';
import type { Registry, DataName, RegistryIssue, Consumer } from './registry';

/* ================= 工具 ================= */
function el<T extends HTMLElement = HTMLElement>(html: string): T {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild as T;
}
function $(sel: string): HTMLElement | null {
  return document.querySelector(sel);
}
function icons() {
  try { createIcons(); } catch { /* lucide 不可用时静默降级 */ }
}
function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;');
}

/* ================= 全局状态 ================= */
const state = {
  zoom: 1,
  panX: 0,
  panY: 0,
  selectedId: '',
  viewMode: 'global' as 'global' | 'detail',
  tab: 'issues' as PanelTab,
  feedback: '修改' as FeedbackAction,
  safeMode: true,
  registryOpen: false,
  reg: null as Registry | null,
  // V2 · 来源语义编辑：语义层改来源（不碰连线），本地覆盖 DSL 解析结果
  sourceOverrides: new Map<string, Consumer[]>(),
  srcEditOpen: false,
  pos: new Map<string, { x: number; y: number }>(),
  heights: new Map<string, number>(),
  project: sources[0].project,
  // 视图栈：stack[0]=顶层(root)，栈顶=当前正在渲染的视图
  stack: [] as IRView[],
  // 面包屑段（供回退）
  crumbs: [] as { id: string; label: string }[],
  dragging: null as null
    | { type: 'node'; id: string; offX: number; offY: number; moved: boolean }
    | { type: 'pan'; startX: number; startY: number; startPanX: number; startPanY: number; moved: boolean },
};

type PanelTab = 'params' | 'issues' | 'code' | 'io';
type FeedbackAction = '保留' | '修改' | '删除' | '新增';

const viewport = $('#canvas-viewport')!;
const world = $('#canvas-world') as HTMLElement;
const nodesLayer = $('#nodes-layer')!;
const connectionsSvg = $('#connections') as unknown as SVGSVGElement;
const panel = $('#panel')!;

/* ================= 当前视图 ================= */
function currentView(): IRView {
  return state.stack[state.stack.length - 1];
}
function viewW() { return currentView().width; }
function viewH() { return currentView().height; }

/* ================= 连线：贝塞尔路径 ================= */
function nodeCenter(n: IRNode) {
  return { x: n.x, y: n.y + (state.heights.get(n.id) ?? n.h) / 2 };
}
function edgePath(e: IREdge): string {
  const byId = new Map(currentView().nodes.map((n) => [n.id, n]));
  const a = nodeCenter(byId.get(e.from)!);
  const b = nodeCenter(byId.get(e.to)!);
  const dx = Math.max(24, Math.min(60, (b.x - a.x) * 0.5));
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`;
}
/* ================= V2 · 免连线数据流 ==============
   不再把功能间交叉线画满底图；依赖靠"数据名匹配"隐式接上。
   想深究才"埋点"：选中某节点时，才亮起它的来源(入边)与去向(出边)。
   contains（树结构）不进 edges，始终干净。================= */
function renderConnections() {
  const v = currentView();
  connectionsSvg.setAttribute('width', String(v.width));
  connectionsSvg.setAttribute('height', String(v.height));
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const defs = `<defs>
    <marker id="arr-active" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--dslw-connection-active)"/></marker>
  </defs>`;
  let paths = '';
  if (state.selectedId && byId.get(state.selectedId)) {
    v.edges.forEach((e) => {
      const from = byId.get(e.from), to = byId.get(e.to);
      if (!from || !to) return;
      const isIn = e.to === state.selectedId;    // 来源（实线高亮）
      const isOut = e.from === state.selectedId; // 去向（虚线淡显）
      if (!isIn && !isOut) return;
      paths += `<path class="flow-reveal ${isIn ? 'in' : 'out'}" d="${edgePath(e)}" marker-end="url(#arr-active)"/>`;
    });
  }
  connectionsSvg.innerHTML = defs + paths;
}

/* ================= 节点角色→图标 ================= */
function iconFor(n: IRNode): string {
  const map: Record<string, string> = {
    llm: 'brain', actor: 'user', port: 'plug', container: 'layers',
    host: 'server', data: 'database', store: 'database', stage: 'workflow',
    scanner: 'scan', generator: 'wand-2', processor: 'cpu', writer: 'pen-tool',
    detector: 'search', review: 'clipboard-check', output: 'package', roller: 'conveyor',
  };
  return map[n.role] || map[n.type] || 'square';
}
const statusKindOf: Record<IRStatus, string> = { ok: 'ok', warn: 'warn', info: 'info', gray: 'gray', focus: 'focus' };

/* ================= V2 · 数据名匹配（免连线） ================= */
function producerOf(n: IRNode) { return state.reg?.names.find((d) => d.key === n.id) ?? null; }
function consumersOf(n: IRNode) { return state.reg ? inSources(state.reg, n.id) : []; }
// 来源 = 本地的语义编辑覆盖；无覆盖则退回 DSL 解析
function effectiveSources(n: IRNode): Consumer[] {
  return state.sourceOverrides.get(n.id) ?? consumersOf(n);
}
// 谁在消费"我"（埋点出边；以有效来源为准）
function fedByMe(n: IRNode): IRNode[] {
  return currentView().nodes.filter((x) => x.id !== n.id && effectiveSources(x).some((s) => s.id === n.id));
}
// 可供选择的来源 = 注册表已产出的数据名（②有出才有入 在选项层过滤）
function candidateProducers() {
  return (state.reg?.names ?? []).map((d) => ({ id: d.producer.id, label: d.producer.label, name: d.name }));
}

/* ================= 沙盘节点 ================= */
function nodeHtml(n: IRNode): string {
  const sel = n.id === state.selectedId ? 'selected' : '';
  const drill = n.children
    ? `<button class="dslw-node-drill" data-drill="${n.id}" title="展开子图">${n.children.nodes.length} 项<i data-lucide="chevron-right"></i></button>`
    : `<span class="dslw-node-footer-plain">${n.statusText}</span>`;
  const styleBits: string[] = [];
  if (n.style?.bg) styleBits.push(`background:${n.style.bg}`);
  if (n.style?.color) styleBits.push(`color:${n.style.color}`);
  if (n.style?.border) styleBits.push(`border-color:${n.style.border}`);
  if (n.style?.radius != null) styleBits.push(`border-radius:${n.style.radius}px`);
  const style = styleBits.length ? ` style="${styleBits.join(';')}"` : '';
  const pro = producerOf(n);
  const cons = consumersOf(n);
  const flowChips = (pro || cons.length)
    ? `<div class="dslw-node-flow">
        ${pro ? `<span class="dslw-node-pro" title="产出名 · 被 ${pro.consumers.length} 处消费，靠名字匹配"><i data-lucide="log-out"></i>${esc(pro.name)}</span>` : ''}
        ${cons.length ? `<span class="dslw-node-con" title="埋点 · ${cons.map((c) => c.label).join('、')}"><i data-lucide="log-in"></i>${cons.length} 来源</span>` : ''}
      </div>`
    : '';
  return `<div class="dslw-node ${sel}" data-id="${n.id}"${style}
      style="left:${n.x}px;top:${n.y}px;width:${n.w}px;">
    <span class="dslw-node-port in"></span>
    <span class="dslw-node-port out"></span>
    <div class="dslw-node-status"><span class="dslw-status-dot ${statusKindOf[n.status]}"></span><span class="dslw-status-text ${statusKindOf[n.status]}${n.status === 'focus' ? ' focus-text' : ''}">${n.statusText}</span></div>
    <div class="dslw-node-title-row"><div class="dslw-node-icon"><i data-lucide="${iconFor(n)}"></i></div><div class="dslw-node-name">${esc(n.label)}</div></div>
    <div class="dslw-node-desc"><span class="dslw-node-role">${esc(n.role)}</span>${esc(n.panel?.subtitle || n.statusText)}</div>
    ${flowChips}
    <div class="dslw-node-footer">${drill}</div>
  </div>`;
}
function renderNodes() {
  nodesLayer.innerHTML = currentView().nodes.map((n) => nodeHtml(n)).join('');
  icons();
  measureHeights();
}
function measureHeights() {
  nodesLayer.querySelectorAll<HTMLElement>('.dslw-node').forEach((nd) => {
    const id = nd.dataset.id!;
    state.heights.set(id, nd.offsetHeight);
  });
}

/* ================= 小地图 ================= */
const mm = $('#minimap')!;
function renderMinimap() {
  const mw = mm.clientWidth, mh = mm.clientHeight;
  const sx = mw / viewW(), sy = mh / viewH();
  const dots = currentView().nodes.map((n) => {
    const c = colorOf(n.status);
    return `<div class="mm-node" style="top:${n.y * sy}px;left:${n.x * sx}px;background:${c};"></div>`;
  }).join('');
  const vx = -state.panX / state.zoom, vy = -state.panY / state.zoom;
  const vw = viewport.clientWidth / state.zoom, vh = viewport.clientHeight / state.zoom;
  const vp = `<div class="mm-viewport" style="top:${vy * sy}px;left:${vx * sx}px;width:${vw * sx}px;height:${vh * sy}px;"></div>`;
  mm.innerHTML = dots + vp;
  const legend = $('#canvas .dslw-legend') as HTMLElement;
  legend.innerHTML = `
    <div class="dslw-legend-item"><span class="dslw-legend-dot" style="background:var(--dslw-success);"></span>正常</div>
    <div class="dslw-legend-item"><span class="dslw-legend-dot" style="background:var(--dslw-info);"></span>待确认/可展开</div>
    <div class="dslw-legend-item"><span class="dslw-legend-dot" style="background:var(--dslw-warning);"></span>有问题/有注记</div>
    <div class="dslw-legend-item"><span class="dslw-legend-dot" style="background:var(--dslw-brand);"></span>焦点</div>`;
}
function colorOf(s: IRStatus): string {
  switch (s) {
    case 'ok': return 'var(--dslw-success)';
    case 'warn': return 'var(--dslw-warning)';
    case 'info': return 'var(--dslw-info)';
    case 'focus': return 'var(--dslw-brand)';
    default: return 'var(--dslw-chart-2)';
  }
}

/* ================= 视口变换 ================= */
function clampZoom(z: number) { return Math.min(1.6, Math.max(0.25, z)); }
function applyTransform() {
  world.style.transform = `translate(${state.panX}px,${state.panY}px) scale(${state.zoom})`;
  world.style.width = `${viewW()}px`;
  world.style.height = `${viewH()}px`;
  $('#zoom-val')!.textContent = `${Math.round(state.zoom * 100)}%`;
  renderMinimap();
}
function fitToView() {
  const vw = viewport.clientWidth, vh = viewport.clientHeight;
  state.zoom = clampZoom(Math.min(vw / viewW(), vh / viewH(), 1.15));
  state.panX = (vw - viewW() * state.zoom) / 2;
  state.panY = (vh - viewH() * state.zoom) / 2;
  applyTransform();
}
function focusOn(id: string, zoom = 1.4) {
  const n = currentView().nodes.find((x) => x.id === id);
  if (!n) return;
  const cx = n.x + n.w / 2;
  const cy = n.y + (state.heights.get(id) ?? n.h) / 2;
  state.zoom = clampZoom(zoom);
  state.panX = viewport.clientWidth / 2 - cx * state.zoom;
  state.panY = viewport.clientHeight / 2 - cy * state.zoom;
  applyTransform();
}
function applyViewMode(mode: 'global' | 'detail') {
  state.viewMode = mode;
  if (mode === 'global') fitToView();
  else if (state.selectedId) focusOn(state.selectedId);
  $('#view-toggle')!.querySelectorAll<HTMLElement>('.dslw-seg-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === mode));
}

/* ================= 导航：下钻 / 回退 / 换数据源 ================= */
function breadcrumb() {
  const bc = $('#breadcrumb')!;
  const segs = state.crumbs.map((c, i) => {
    const isLast = i === state.crumbs.length - 1;
    return isLast
      ? `<span class="dslw-bc-current">${esc(c.label)}</span>`
      : `<button class="dslw-bc-seg" data-crumb="${c.id}">${esc(c.label)}</button><i data-lucide="chevron-right" class="dslw-bc-arrow"></i>`;
  }).join('');
  bc.innerHTML = `<i data-lucide="folder"></i><span class="dslw-bc-project">${esc(state.project.title)}</span><i data-lucide="chevron-right" class="dslw-bc-arrow"></i>${segs}`;
  icons();
  bc.querySelectorAll<HTMLElement>('.dslw-bc-seg').forEach((b) =>
    b.addEventListener('click', () => backTo(b.dataset.crumb!)));
  bc.querySelector<HTMLElement>('.dslw-bc-project')!.addEventListener('click', () => backTo(state.stack[0].id));
}
function goToView(view: IRView, id: string, label: string) {
  // 把节点坐标(map by id)重置为当前视图新坐标（不同来源 id 可能不同）
  state.pos = new Map(view.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  // 避免 crumbs 重复（被 drill 调用时 id 唯一；被 breadcrumb 复用）
  if (!state.crumbs.some((c) => c.id === id)) state.crumbs.push({ id, label });
  state.selectedId = '';
  state.stack.push(view);
  renderAll();
  applyViewMode('global');
}
function backTo(id: string) {
  const idx = state.stack.findIndex((v) => v.id === id);
  if (idx < 0) return;
  state.stack = state.stack.slice(0, idx + 1);
  state.crumbs = state.crumbs.filter((c) => state.stack.some((v) => v.id === c.id));
  const v = currentView();
  state.pos = new Map(v.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  state.selectedId = '';
  renderAll();
  applyViewMode('global');
}
function drill(id: string) {
  const n = currentView().nodes.find((x) => x.id === id);
  if (!n?.children) return;
  goToView(n.children, n.children.id, n.label);
}
function loadProject(p: IRProject, fromCrumbsReset = false) {
  state.project = p;
  state.stack = [p.root];
  state.crumbs = [];
  state.selectedId = '';
  state.pos = new Map(p.root.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  renderAll();
  applyViewMode('global');
  $(`.dslw-project-name`)!.textContent = p.title;
  if (!fromCrumbsReset) toast(`已切换到「${p.title}」 · ${p.datasource}`, 'database');
}

/* ================= 右侧面板（IR） ================= */
function renderPanel() {
  const n = currentView().nodes.find((x) => x.id === state.selectedId);
  if (!n) { panel.innerHTML = `<div class="dslw-panel-body"><div class="dslw-empty">点击一个节点查看详情、问题与参数。</div></div>`; return; }
  const p: IRPanel = n.panel || emptyPanel(n);
  // V2 · 数据流埋点：本节点的产出/来源（免连线，想深究才看明细）
  const proP = producerOf(n);
  const consP = consumersOf(n);
  const flowBlock = (proP || consP.length)
    ? `<div class="dslw-flowcard">
        ${proP ? `<div class="dslw-flowcard-t"><i data-lucide="log-out"></i>产出名 <b>${esc(proP.name)}</b> · ${proP.consumers.length} 处消费</div>${proP.consumers.map((c) => `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">${esc(c.label)}</span><span class="dslw-flowcard-via">${esc(c.via)}</span></div>`).join('')}` : ''}
        ${consP.length ? `<div class="dslw-flowcard-t"><i data-lucide="log-in"></i>来源（埋点 · 靠数据名匹配）</div>${consP.map((c) => `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">${esc(c.label)}</span><span class="dslw-flowcard-via">${esc(c.via)}</span></div>`).join('')}` : ''}
      </div>`
    : '';
  const tabOrder: PanelTab[] = ['issues', 'params', 'code', 'io'];
  const has = (t: PanelTab) =>
    t === 'issues' ? (p.issues?.length ?? 0) > 0
    : t === 'params' ? (p.params?.length ?? 0) > 0
    : t === 'code' ? !!(p.code && p.code.length)
    : !!p.io;
  const defaultTab: PanelTab = tabOrder.find(has) || 'params';
  state.tab = defaultTab;

  const tabsHtml = tabOrder.filter(has).map((t) => {
    let label = t === 'params' ? '参数配置' : t === 'issues' ? `问题清单 (${p.issues?.length ?? 0})` : t === 'code' ? '关联代码' : '输入输出';
    return `<button class="dslw-tab ${t === defaultTab ? 'active' : ''}" data-tab="${t}">${label}</button>`;
  }).join('') || `<button class="dslw-tab active" data-tab="params">概览</button>`;

  const sectionHtml = tabOrder.map((t) =>
    has(t)
      ? `<div class="dslw-panel-section ${t === defaultTab ? 'is-active' : ''}" data-pane="${t}">${paneHtml(t, p)}</div>`
      : `<div class="dslw-panel-section ${t === defaultTab ? 'is-active' : ''}" data-pane="${t}"><div class="dslw-empty">暂无</div></div>`
  ).join('');

  panel.innerHTML = `
    <div class="dslw-panel-header">
      <button class="dslw-panel-close" id="panel-close" title="关闭面板"><i data-lucide="x"></i></button>
      ${p.badge ? `<span class="dslw-badge ${p.badge.cls}">${esc(p.badge.text)}</span>` : ''}
      <div class="dslw-panel-title">${esc(p.title)}</div>
      <div class="dslw-panel-subtitle">${esc(p.subtitle)}</div>
      ${p.explain ? `<div class="dslw-explain-card">
        <div class="dslw-explain-title">这是什么？</div><div class="dslw-explain-body">${esc(p.explain.what)}</div>
        ${p.explain.why ? `<div class="dslw-explain-title">为什么需要它？</div><div class="dslw-explain-body">${esc(p.explain.why)}</div>` : ''}
      </div>` : ''}
      ${flowBlock}
      ${n.children ? `<div class="dslw-panel-drill"><i data-lucide="chevrons-down"></i>内含子图 <b>${n.children.nodes.length}</b> 个节点，可双击节点或点击沙盘上的展开按钮下钻</div>` : ''}
    </div>
    <div class="dslw-tabs no-scrollbar">${tabsHtml}</div>
    <div class="dslw-panel-body">${sectionHtml}</div>
    <div class="dslw-feedback">
      <div class="dslw-feedback-title">提交你的看法 · ${esc(n.label)}</div>
      <div class="dslw-feedback-actions" id="fb-actions">
        ${(['保留', '修改', '删除', '新增'] as FeedbackAction[]).map((a) => `<button class="dslw-fb-btn ${a === state.feedback ? 'active' : ''}" data-fb="${a}">${a}</button>`).join('')}
      </div>
      <textarea class="dslw-feedback-textarea" id="fb-input" placeholder="用自然语言描述你的想法，AI会理解并重新生成"></textarea>
      <div class="dslw-feedback-foot">
        <span class="dslw-feedback-hint">你也可以拖拽沙盘模块调整流程</span>
        <button class="dslw-feedback-send" id="fb-send"><i data-lucide="send"></i>发送</button>
      </div>
    </div>`;
  icons();

  $('#panel-close')!.addEventListener('click', () => panel.classList.remove('is-open'));
  panel.querySelectorAll<HTMLElement>('.dslw-tab').forEach((tb) =>
    tb.addEventListener('click', () => switchTab(tb.dataset.tab as PanelTab)));
  $('#fb-actions')!.querySelectorAll<HTMLElement>('.dslw-fb-btn').forEach((b) =>
    b.addEventListener('click', () => {
      state.feedback = b.dataset.fb as FeedbackAction;
      $('#fb-actions')!.querySelectorAll('.dslw-fb-btn').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    }));
  $('#fb-send')!.addEventListener('click', sendFeedback);
  panel.querySelectorAll<HTMLElement>('.dslw-issue-btn').forEach((b) => b.addEventListener('click', onIssueAction));
  panel.querySelectorAll<HTMLInputElement>('input, select').forEach((i) =>
    i.addEventListener('input', () => toast('参数已更新（本地预览）', 'refresh-cw')));
  panel.classList.add('is-open');
}
function emptyPanel(n: IRNode): IRPanel {
  return {
    badge: { text: n.role, cls: 'dslw-badge-gray' },
    title: n.label, subtitle: n.statusText, statusText: n.statusText,
    issues: [], params: [],
    io: n.shapes ? { input: n.shapes.in || '', output: n.shapes.out || '' } : undefined,
  };
}
function paneHtml(t: PanelTab, p: IRPanel): string {
  if (t === 'params') return paramsHtml(p.params ?? []);
  if (t === 'issues') return issueList(p);
  if (t === 'code') return codeHtml(p.code ?? []);
  return ioHtml(p.io!);
}
function paramsHtml(params: IRParam[]): string {
  if (!params.length) return `<div class="dslw-empty">此环节暂无参数配置</div>`;
  return params.map((pa) => {
    const head = pa.type === 'toggle'
      ? `<div class="dslw-param-toggle-row"><div><div class="dslw-param-label">${esc(pa.label)}</div><div class="dslw-param-desc">${esc(pa.desc)}</div></div><button class="dslw-toggle ${pa.value ? 'on' : ''}"></button></div>`
      : `<div class="dslw-param-head"><span class="dslw-param-label">${esc(pa.label)}</span>${pa.type === 'range' || pa.type === 'number' ? `<span style="font-family:var(--dslw-font-mono);font-size:12px;color:var(--dslw-muted-foreground);">${pa.value}</span>` : ''}</div><div class="dslw-param-desc">${esc(pa.desc)}</div>`;
    let input = '';
    if (pa.type === 'text') input = `<div class="dslw-param-input"><input class="dslw-input" type="text" value="${esc(pa.value)}"/></div>`;
    else if (pa.type === 'number') input = `<div class="dslw-param-input"><input class="dslw-input" type="text" value="${esc(pa.value)}"/></div>`;
    else if (pa.type === 'range') input = `<div class="dslw-param-input"><input class="dslw-slider" type="range" min="${pa.min ?? 0}" max="${pa.max ?? 10}" value="${esc(pa.value)}"/><input class="dslw-input" type="text" value="${esc(pa.value)}"/></div>`;
    else if (pa.type === 'select') input = `<select class="dslw-select"><option>${esc(pa.value)}</option></select>`;
    else if (pa.type === 'unit') input = `<div class="dslw-param-input"><input class="dslw-input" type="text" value="${esc(pa.value)}"/><select class="dslw-select" style="width:auto;"><option>${esc(pa.unit || '')}</option></select></div>`;
    else if (pa.type === 'code') input = `<div class="dslw-codeblock">${esc(pa.value)}</div>`;
    return `<div class="dslw-param">${head}${input}</div>`;
  }).join('');
}
function issueList(p: IRPanel): string {
  if (!p.issues?.length) return `<div class="dslw-empty">✓ 此环节暂无待处理问题</div>`;
  return p.issues.map((iss) => `
    <div class="dslw-issue ${iss.severe ? 'severe' : ''} ${iss.resolved ? 'resolved' : ''}" data-issue="${iss.id}">
      <div class="dslw-issue-head"><span class="dslw-badge ${iss.tagCls}">${esc(iss.tag)}</span><span class="dslw-issue-title">${esc(iss.title)}</span></div>
      <div class="dslw-issue-desc">${esc(iss.desc)}</div>
      <div class="dslw-issue-actions">
        <button class="dslw-issue-btn primary" data-action="accept">采纳建议</button>
        <button class="dslw-issue-btn" data-action="ignore">忽略</button>
        <button class="dslw-issue-btn" data-action="discuss">讨论</button>
      </div>
    </div>`).join('');
}
function codeHtml(code: IRPanel['code']): string {
  if (!code || !code.length) return `<div class="dslw-empty">无关联代码</div>`;
  return code.map((c) => `
    <div class="dslw-code-file">
      <div class="dslw-code-path"><i data-lucide="file-code"></i>${esc(c.path)}</div>
      ${c.responsibility ? `<div class="dslw-code-desc">${esc(c.responsibility)}</div>` : ''}
      ${c.apis.length ? `<div class="dslw-code-apis">${c.apis.map((a) => `<code>${esc(a)}</code>`).join('')}</div>` : ''}
      ${c.deps.length ? `<div class="dslw-code-deps">依赖：${c.deps.map((d) => `<span class="dslw-chip">${esc(d)}</span>`).join('')}</div>` : ''}
    </div>`).join('');
}
function ioHtml(io: { input?: string; output?: string }): string {
  return `
    <div class="dslw-code-label">输入示例</div><div class="dslw-codeblock">${esc(io.input || '{ }')}</div>
    <div class="dslw-code-label">输出示例</div><div class="dslw-codeblock">${esc(io.output || '{ }')}</div>`;
}
function switchTab(tab: PanelTab) {
  if (!tab) return;
  state.tab = tab;
  panel.querySelectorAll('.dslw-tab').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.tab === tab));
  panel.querySelectorAll('.dslw-panel-section').forEach((s) => s.classList.toggle('is-active', (s as HTMLElement).dataset.pane === tab));
}
function onIssueAction(e: Event) {
  const btn = e.currentTarget as HTMLElement;
  const issueEl = btn.closest<HTMLElement>('.dslw-issue')!;
  const action = btn.dataset.action;
  const msg = action === 'accept' ? '已采纳建议，变更进入待审清单' : action === 'ignore' ? '已忽略该问题' : '已发起讨论';
  issueEl.classList.add('resolved');
  const tabTitle = panel.querySelector<HTMLElement>('.dslw-tab[data-tab="issues"]');
  const remain = panel.querySelectorAll('.dslw-issue:not(.resolved)').length;
  if (tabTitle && !remain) tabTitle.textContent = '问题清单 (0)';
  toast(msg, action === 'accept' ? 'check' : 'message-square');
}
function sendFeedback() {
  const btn = $('#fb-send') as HTMLButtonElement;
  const text = ($('#fb-input') as HTMLTextAreaElement).value.trim();
  btn.innerHTML = `<span class="dslw-fb-progress"><span class="spinner"></span>AI 处理中…</span>`;
  btn.disabled = true;
  setTimeout(() => {
    btn.innerHTML = `<i data-lucide="send"></i>发送`;
    icons(); btn.disabled = false;
    ($('#fb-input') as HTMLTextAreaElement).value = '';
    toast(`已按“${state.feedback}”意见交给 AI（${text ? '附言：' + text.slice(0, 20) + '…' : '无附言'}）`, 'sparkles');
  }, 1600);
}

/* ================= Toast ================= */
function toast(msg: string, icon = 'info') {
  const wrap = $('#toasts')!;
  const t = el(`<div class="dslw-toast"><i data-lucide="${icon}"></i><span>${msg}</span></div>`);
  wrap.appendChild(t);
  icons();
  setTimeout(() => {
    t.classList.add('leaving');
    t.addEventListener('animationend', () => t.remove());
  }, 2600);
}

/* ================= 统一渲染入口 ================= */
function renderAll() {
  // 先建注册表：节点卡片要据此标注"产出名 / 来源"（数据名匹配免连线的前提）
  state.reg = buildRegistry(currentView());
  world.style.width = `${viewW()}px`;
  world.style.height = `${viewH()}px`;
  renderNodes();
  renderConnections();
  renderMinimap();
  breadcrumb();
  if (state.selectedId) renderPanel();
  else panel.classList.contains('is-open') && renderPanel();
  refreshRegistry(false);
}

/* ================= 数据名注册表 ================= */
const registryEl = $('#registry')!;
function refreshRegistry(forceOpen?: boolean) {
  state.reg = buildRegistry(currentView());
  if (forceOpen) { state.registryOpen = !state.registryOpen; registryEl.classList.toggle('is-open', state.registryOpen); }
  if (!registryEl.classList.contains('is-open')) return;
  const reg = state.reg!;
  const issueBadge = reg.issues.length ? `<span class="dslw-badge dslw-badge-danger">${reg.issues.length}</span>` : '';
  registryEl.innerHTML = `
    <div class="dslw-registry-head">
      <div class="dslw-registry-title"><i data-lucide="database"></i>数据名注册表</div>
      <button class="dslw-registry-close" id="registry-close" title="关闭"><i data-lucide="x"></i></button>
    </div>
    <div class="dslw-registry-stats">
      <span><b>${reg.nameCount}</b> 条数据名</span>
      <span><b>${reg.issues.length}</b> 条校验</span>
      ${issueBadge}
    </div>
    ${reg.issues.length ? `<div class="dslw-registry-issues">${reg.issues.map(issueHtml).join('')}</div>` : `<div class="dslw-empty">✓ 注册表通过两条规则校验（产出名唯一 · 有出才有入）</div>`}
    ${reg.isolated.length ? `<div class="dslw-registry-hint"><i data-lucide="info"></i>${reg.isolated.length} 个节点未参与数据流（可能是容器/待接线/该被隐式采集）</div>` : ''}
    <div class="dslw-registry-sub">数据名（产出者 → 消费方）</div>
    <div class="dslw-registry-list">${reg.names.map(nameHtml).join('') || `<div class="dslw-empty">当前视图没有 flow 数据流（cotains 是树结构，不登记数据名）</div>`}</div>`;
  icons();
  $('#registry-close')!.addEventListener('click', () => { state.registryOpen = false; registryEl.classList.remove('is-open'); });
  registryEl.querySelectorAll<HTMLElement>('[data-nid]').forEach((n) =>
    n.addEventListener('click', () => { const id = n.dataset.nid!; selectNode(id, { suppressToast: true }); focusOn(id); }));
}
function issueHtml(iss: RegistryIssue): string {
  return `<div class="dslw-regissue"><span class="dslw-badge ${iss.tagCls}">${esc(iss.tag)}</span><div><div class="dslw-regissue-title">${esc(iss.title)}</div><div class="dslw-regissue-desc">${esc(iss.desc)}</div></div></div>`;
}
function nameHtml(d: DataName): string {
  const many = d.consumers.length > 1 ? '<span class="dslw-chip dslw-chip-brand">多处引用·类数据池</span>' : '';
  const cons = d.consumers.length
    ? d.consumers.map((c) => `<span class="dslw-regname-consumer" data-nid="${c.id}" title="定位：${esc(c.label)}">${esc(c.label)}</span>`).join('')
    : '<span class="dslw-muted">—</span>';
  return `<div class="dslw-regname" data-nid="${d.producer.id}">
    <div class="dslw-regname-row">
      <b>${esc(d.name)}</b>${many}
      <span class="dslw-regname-producer" title="产出者">← ${esc(d.producer.label)}</span>
    </div>
    <div class="dslw-regname-cons"><span class="dslw-regname-cons-label">消费:</span>${cons}</div>
  </div>`;
}

/* ================= 事件绑定 ================= */
function bindStatic() {
  $('#zoom-in')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom * 1.15); applyTransform(); });
  $('#zoom-out')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom / 1.15); applyTransform(); });

  $('#view-toggle')!.querySelectorAll<HTMLElement>('.dslw-seg-btn').forEach((b) =>
    b.addEventListener('click', () => applyViewMode(b.dataset.view as 'global' | 'detail')));

  $('#ai-regenerate')!.addEventListener('click', () => {
    toast('AI 正在重新生成 DSL…', 'sparkles');
    setTimeout(() => toast('重新生成完成，建议 7 处变更', 'check'), 1400);
  });
  $('#sync-finalize')!.addEventListener('click', () => {
    if (!state.safeMode) { toast('安全模式已关闭：已直接回写代码', 'check'); return; }
    toast('已生成定稿变更清单，等待你逐层确认', 'shield-check');
  });

  $('#safe-toggle')!.addEventListener('click', () => {
    state.safeMode = !state.safeMode;
    $('#safe-toggle')!.classList.toggle('on', state.safeMode);
    $('#safe-status')!.textContent = state.safeMode ? '评审中 · 安全模式开' : '评审中 · 安全模式关';
    toast(state.safeMode ? '已开启安全模式，回写需逐层确认' : '已关闭安全模式，回写自动执行', 'shield');
  });

  $('#fit-btn')!.addEventListener('click', fitToView);
  $('#hint-fit')!.addEventListener('click', (e) => { e.preventDefault(); fitToView(); });
  $('#help-btn')!.addEventListener('click', () => toast('点击节点查看详情 · 双击可展开子图 · 拖动节点调整流程', 'help-circle'));
  $('#panel-trigger')!.addEventListener('click', () => panel.classList.add('is-open'));
  $('#registry-trigger')!.addEventListener('click', () => {
    const open = !registryEl.classList.contains('is-open');
    state.registryOpen = open;
    registryEl.classList.toggle('is-open', open);
    refreshRegistry();
  });

  document.querySelectorAll<HTMLElement>('.dslw-nav-item').forEach((item) =>
    item.addEventListener('click', () => {
      if (item.dataset.nav === 'sandbox') return;
      toast('演示版仅开放“沙盘视图”，其余视图占位', 'info');
      closeSidebar();
    }));

  $('#menu-btn')!.addEventListener('click', openSidebar);
  $('#backdrop')!.addEventListener('click', () => { closeSidebar(); panel.classList.remove('is-open'); });

  // 数据源切换
  const sel = $('#ds-switch') as HTMLSelectElement;
  sources.forEach((s) => sel.add(new Option(s.label, s.id)));
  sel.addEventListener('change', () => {
    const src = sources.find((s) => s.id === sel.value);
    if (src) loadProject(src.project);
  });
}

/* ================= 沙盘交互 ================= */
nodesLayer.addEventListener('pointerdown', (e) => {
  const nodeEl = (e.target as HTMLElement).closest<HTMLElement>('.dslw-node');
  if (!nodeEl) return;
  const id = nodeEl.dataset.id!;
  selectNode(id, { suppressToast: true });
  e.preventDefault();
  state.dragging = {
    type: 'node', id,
    offX: (e.clientX - viewport.getBoundingClientRect().left - state.panX) / state.zoom - state.pos.get(id)!.x,
    offY: (e.clientY - viewport.getBoundingClientRect().top - state.panY) / state.zoom - state.pos.get(id)!.y,
    moved: false,
  };
  nodeEl.setPointerCapture(e.pointerId);
});
nodesLayer.addEventListener('pointermove', (e) => {
  const d = state.dragging;
  if (!d || d.type !== 'node') return;
  const vp = viewport.getBoundingClientRect();
  const wx = (e.clientX - vp.left - state.panX) / state.zoom - d.offX;
  const wy = (e.clientY - vp.top - state.panY) / state.zoom - d.offY;
  if (!d.moved && Math.hypot(wx - state.pos.get(d.id)!.x, wy - state.pos.get(d.id)!.y) > 3) {
    d.moved = true;
    world.classList.add('canvas-dragging');
  }
  if (!d.moved) return;
  const p = state.pos.get(d.id)!;
  p.x = Math.round(Math.max(0, wx));
  p.y = Math.round(Math.max(0, wy));
  const n = currentView().nodes.find((x) => x.id === d.id)!;
  n.x = p.x; n.y = p.y;
  const nodeEl = nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${d.id}"]`)!;
  nodeEl.style.left = p.x + 'px';
  nodeEl.style.top = p.y + 'px';
  nodeEl.classList.add('is-dragging');
  renderConnections();
  renderMinimap();
});
function endDrag() {
  const d = state.dragging;
  if (d?.type === 'node') {
    if (d.moved) toast('已调整节点位置', 'move');
    world.classList.remove('canvas-dragging');
    nodesLayer.querySelectorAll('.dslw-node').forEach((n) => n.classList.remove('is-dragging'));
    renderMinimap();
    renderConnections();
  }
  state.dragging = null;
}
nodesLayer.addEventListener('pointerup', endDrag);
nodesLayer.addEventListener('pointercancel', endDrag);

viewport.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.dslw-node')) return;
  if ((e.target as HTMLElement).closest('a, button, .dslw-canvas-control')) return;
  state.dragging = { type: 'pan', startX: e.clientX, startY: e.clientY, startPanX: state.panX, startPanY: state.panY, moved: false };
});
viewport.addEventListener('pointermove', (e) => {
  const d = state.dragging;
  if (!d || d.type !== 'pan') return;
  const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
  if (!d.moved && Math.hypot(dx, dy) > 4) { d.moved = true; viewport.classList.add('is-panning'); world.classList.add('canvas-dragging'); }
  if (!d.moved) return;
  state.panX = d.startPanX + dx;
  state.panY = d.startPanY + dy;
  applyTransform();
});
viewport.addEventListener('pointerup', () => {
  const d = state.dragging;
  if (d?.type === 'pan' && !d.moved) clearSelection();
  viewport.classList.remove('is-panning');
  world.classList.remove('canvas-dragging');
  state.dragging = null;
});
viewport.addEventListener('wheel', (e) => {
  e.preventDefault();
  state.zoom = clampZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 0.9));
  applyTransform();
}, { passive: false });

// 双击下钻（细分子图）
nodesLayer.addEventListener('dblclick', (e) => {
  const nodeEl = (e.target as HTMLElement).closest<HTMLElement>('.dslw-node');
  if (!nodeEl) return;
  drill(nodeEl.dataset.id!);
});
// 兜底：footer 展开按钮
document.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('.dslw-node-drill');
  if (!b) return;
  e.stopPropagation();
  drill(b.dataset.drill!);
});

/* ================= 版本滑条 ================= */
const thumb = $('#slider-thumb')!;
const overlay = $('#swap-overlay')!;
thumb.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  overlay.classList.add('is-open');
  thumb.classList.add('holding');
  (thumb as HTMLElement).setPointerCapture(e.pointerId);
});
thumb.addEventListener('pointerup', cancelSwap);
thumb.addEventListener('pointercancel', cancelSwap);
function cancelSwap() {
  overlay.classList.remove('is-open');
  thumb.classList.remove('holding');
}

/* ================= 选择 ================= */
function selectNode(id: string, opts?: { suppressToast?: boolean }) {
  if (state.selectedId === id) { panel.classList.add('is-open'); return; }
  state.selectedId = id;
  renderNodes();
  renderPanel();
  renderConnections(); // 埋点：选中才亮起来源/去向
  if (!opts?.suppressToast) toast(`正在查看：${currentView().nodes.find((x) => x.id === id)?.label}`, 'pointer');
}
function clearSelection() {
  state.selectedId = '';
  panel.innerHTML = `<div class="dslw-panel-body"><div class="dslw-empty">在沙盘上点击一个节点，查看它的详情、问题清单与参数</div></div>`;
  renderNodes();
  renderConnections(); // 收起埋点
  panel.classList.add('is-open');
}

function openSidebar() { $('#sidebar')!.classList.add('is-open'); $('#backdrop')!.classList.add('is-visible'); }
function closeSidebar() { $('#sidebar')!.classList.remove('is-open'); $('#backdrop')!.classList.remove('is-visible'); }

/* ================= 初始化 ================= */
function init() {
  bindStatic();
  loadProject(sources[0].project, true);
}
init();