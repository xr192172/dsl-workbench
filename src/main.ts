/* ============================================================
   main —— IR 驱动的通用渲染器
   前端只面对 IR：任意来源(人工审定骨架 / design-canvas DSL)都经
   normalize 归一化到 IR，再由这里的渲染器绘制。
   · 顶层(root) → 子图递归(children) 实现"细分展开顶层"
   · 数据源切换、面包屑回退、分层视图、代码/IO 面板
   ============================================================ */
import './styles/app.css';
import { createIcons, icons as lucideIcons } from 'lucide';
import type {
  IRNode, IREdge, IRPanel, IRProject, IRView, IRStatus, IRParam,
} from './ir/types';
import { sources } from './data/sources';
import { buildRegistry, inSources } from './registry';
import type { Registry, DataName, RegistryIssue, Consumer } from './registry';
import {
  renderSubview, countNodes, issuesCount, contractDiffHtml,
} from './views';
import type { VersionEntry, SyncEntry, SubViewTab, SubViewContext } from './views';
import { isResidual, RESIDUAL_THRESHOLD, shapeLabel } from './probe';
import type { Probe } from './probe';
import { buildContract, applyProbeObservation } from './contract';
import type { ContractEntry } from './contract';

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
  try { createIcons({ icons: lucideIcons }); } catch (e) { /* 图标不可用时静默降级 */ console.error(e); }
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
  srcEditNode: '',
  pos: new Map<string, { x: number; y: number }>(),
  heights: new Map<string, number>(),
  project: sources[0].project,
  // 侧栏子视图：当前激活 tab（sandbox=沙盘；其余=true 渲染子视图）
  svTab: 'sandbox' as SubViewTab,
  // 版本栈 + 同步日志（子视图的真实数据源，事件驱动累积）
  versions: [] as VersionEntry[],
  log: [] as SyncEntry[],
  // 卡片局部埋点（运行时局部探针）台账：全项目所有已埋点的总账
  probes: [] as Probe[],
  probeSeq: 0,
  // 探针可视化投影：一次"运行观测"触发的数据流动画（令牌沿来/去向边流动 + 数据名标签），短暂展示后自动消隐
  probeFx: null as null | { nodeId: string; input: string[]; output: string[] },
  // 运行时契约台账：静态基线(normalize) + 探针观测回写，单向投影，不写回原始 DSL
  contract: [] as ContractEntry[],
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
const fxSvg = $('#probe-fx') as unknown as SVGSVGElement;
const panel = $('#panel')!;
const openSourceEditorEl = $('#srcedit') as HTMLElement;
const srcBackdrop = $('#srcedit-backdrop') as HTMLElement;
const subviewEl = $('#subview') as HTMLElement;
const canvasEl = $('#canvas') as HTMLElement;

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

/* ================= 探针可视化投影 =================
   一次"运行观测"把该卡的真实数据流画进沙盘：数据令牌沿它的来向/去向边流动，
   卡两侧浮出入/出数据名标签，短暂展示后自动消隐（不留残余视觉）。 */
function probeFxEdges(nodeId: string): { inE: IREdge[]; outE: IREdge[] } {
  const v = currentView();
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const inE: IREdge[] = [], outE: IREdge[] = [];
  v.edges.forEach((e) => {
    if (e.kind !== 'flow' && e.kind !== 'cross') return;
    if (!byId.get(e.from) || !byId.get(e.to) || e.from === e.to) return;
    if (e.to === nodeId) inE.push(e);
    if (e.from === nodeId) outE.push(e);
  });
  return { inE, outE };
}
function renderProbeFx() {
  const fx = state.probeFx;
  fxSvg.setAttribute('width', String(viewW()));
  fxSvg.setAttribute('height', String(viewH()));
  if (!fx) { fxSvg.innerHTML = ''; return; }
  const byId = new Map(currentView().nodes.map((n) => [n.id, n]));
  const { inE, outE } = probeFxEdges(fx.nodeId);
  let tokens = '';
  // 数据令牌：入方向（来源 → 本卡）沿出边方向 = from→to；出方向（本卡 → 消费）同理，均自然方向。
  // 用 SVG animateMotion 沿贝塞尔路径流动；分批 begin 错峰形成连续流。
  const flow = (path: string, kind: 'in' | 'out', i: number) =>
    `<circle class="dslw-fx-dot ${kind}" r="3.4">
       <animateMotion dur="1.15s" repeatCount="indefinite" begin="${(i * 0.16).toFixed(2)}s" path="${path}"/>
     </circle>`;
  inE.forEach((e, i) => { tokens += flow(edgePath(e), 'in', i); });
  outE.forEach((e, i) => { tokens += flow(edgePath(e), 'out', i); });
  // 数据名标签：浮在卡两侧（左 入 / 右 出），循环周期内脉动强调
  const n = byId.get(fx.nodeId);
  let labels = '';
  if (n) {
    const cx = n.x + Math.min(n.w, 240) / 2;
    const cy = n.y + (state.heights.get(n.id) ?? n.h) / 2;
    if (fx.input.length) labels += `<text class="dslw-fx-tag in" x="${cx - 16}" y="${cy}" text-anchor="end"><tspan class="s">入</tspan> ${esc(fx.input.join('、'))}</text>`;
    if (fx.output.length) labels += `<text class="dslw-fx-tag out" x="${cx + 16}" y="${cy}"><tspan class="s">出</tspan> ${esc(fx.output.join('、'))}</text>`;
  }
  fxSvg.innerHTML = tokens + labels;
}
function playProbeFx(nodeId: string, input: string[], output: string[]) {
  state.probeFx = { nodeId, input, output };
  renderProbeFx();
  // 高亮埋点卡，并在一个动画周期后整体消隐（不留残余）
  nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${nodeId}"]`)?.classList.add('is-probing');
  window.setTimeout(() => {
    state.probeFx = null;
    renderProbeFx();
    nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${nodeId}"]`)?.classList.remove('is-probing');
  }, 1600);
}

/* ================= 节点角色→图标 ================= */
function iconFor(n: IRNode): string {
  const map: Record<string, string> = {
    llm: 'brain', actor: 'user', port: 'plug', container: 'layers',
    host: 'server', data: 'database', store: 'database', stage: 'workflow',
    scanner: 'scan', generator: 'wand-2', processor: 'cpu', writer: 'pen-tool',
    detector: 'search', review: 'clipboard-check', output: 'package', roller: 'conveyor',
  };
  return map[n.role] || map[n.type] || iconByLabel(n.label) || 'square';
}
// 兜底：真实 DSL 多数节点不带 type（role 退化成 normal），
// 按 label 关键词给一个便于理解的语义图标，与 mock 风格一致。
function iconByLabel(label: string): string {
  const low = (label || '').toLowerCase();
  if (low.includes('llm') || low.includes('aam') || low.includes('model')) return 'brain';
  if (low.includes('permanent') || low.includes('永久') || low.includes('l0') || low.includes('持久')) return 'database';
  if (low.includes('summary') || low.includes('摘要') || low.includes('archive')) return 'file-text';
  if (low.includes('queue') || low.includes('队列') || low.includes('fifo') || low.includes('list')) return 'list-ordered';
  if (low.includes('round') || low.includes('轮') || low.includes('注入') || low.includes('injection')) return 'clock';
  if (low.includes('retrieval') || low.includes('检索') || low.includes('cache')) return 'zap';
  if (low.includes('compose') || low.includes('组装') || low.includes('composition')) return 'layers';
  return '';
}
const statusKindOf: Record<IRStatus, string> = { ok: 'ok', warn: 'warn', info: 'info', gray: 'gray', focus: 'focus' };

/* ================= V2 · 数据名匹配（免连线） ================= */
function producerOf(n: IRNode) { return state.reg?.names.find((d) => d.key === n.id) ?? null; }
function consumersOf(n: IRNode) { return state.reg ? inSources(state.reg, n.id) : []; }
// 来源 = 本地的语义编辑覆盖；无覆盖则退回 DSL 解析
function effectiveSources(n: IRNode): Consumer[] {
  return state.sourceOverrides.get(n.id) ?? consumersOf(n);
}
// 可供选择的来源 = 注册表已产出的数据名（②有出才有入 在选项层过滤）
function candidateProducers() {
  return (state.reg?.names ?? []).map((d) => ({ id: d.producer.id, label: d.producer.label, name: d.name }));
}
/* ---- 来源编辑的衍生视图 ---- */
function nodeInView(id: string): IRNode | undefined {
  return currentView().nodes.find((n) => n.id === id);
}
// 某产出者的"有效消费方"（以各节点覆盖后的来源为准）
function effectiveConsumersOf(producerId: string): Consumer[] {
  return currentView().nodes
    .filter((x) => x.id !== producerId && effectiveSources(x).some((s) => s.id === producerId))
    .map((x) => {
      const s = effectiveSources(x).find((s) => s.id === producerId)!;
      return { id: x.id, label: x.label, via: s.via };
    });
}
/* ---- 接线校验：注册表两规则（悬空=有出才有入 反例；重名=产出名唯一 反例） ---- */
function validateSource(sourceNodeId: string, producer: { id: string; label: string }, via: string) {
  const self = nodeInView(sourceNodeId);
  if (!self) return { ok: false, reason: '未知', msg: '找不到要接线的节点' };
  if (producer.id === sourceNodeId) return { ok: false, reason: '自身', msg: `不能把「${self.label}」接成自己的来源（一名一定义）` };
  if (!nodeInView(producer.id)) return { ok: false, reason: '悬空', msg: `来源「${producer.label}」在本视图不存在，属悬空引用 · 拒通` };
  if (effectiveSources(self).some((c) => c.id === producer.id)) return { ok: false, reason: '重名', msg: `来源「${producer.label}」已在来源列表，拒绝重复接线 · 拒通` };
  return { ok: true, reason: '', msg: `接线有效：${producer.label} → ${self.label}（${via || ''}）` };
}
// 执行一次来源改动后的重渲染
function refreshNow() {
  renderNodes();
  renderConnections();
  renderMinimap();
  refreshRegistry(false);
}
function setOverride(nodeId: string, sources: Consumer[]) {
  if (!sources.length) state.sourceOverrides.delete(nodeId);
  else state.sourceOverrides.set(nodeId, sources);
  refreshNow();
  if (openSourceEditorEl.matches(':not([hidden])')) renderSourceEditor();
  if (state.selectedId === nodeId) renderPanel();
}

/* ================= 侧栏子视图（版本历史 / 问题清单 / DSL 源码 / 同步记录） ================= */
let syncSeq = 0;
function pushLog(kind: SyncEntry['kind'], text: string) {
  state.log.unshift({ id: `s${++syncSeq}`, time: fmtTime(Date.now()), ts: Date.now(), kind, icon: '', text });
  renderSubviewInto(); // 若正在看同步记录，实时刷新
}
function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function subviewCtx(): SubViewContext {
  return {
    projectTitle: state.project.title,
    view: currentView(),
    reg: state.reg || buildRegistry(currentView()),
    sourceOverrides: state.sourceOverrides,
    versions: state.versions,
    log: state.log,
    probes: state.probes,
    contract: state.contract,
  };
}
function overrideChanges(): string[] {
  return [...state.sourceOverrides.entries()].map(([id, cons]) => {
    const n = currentView().nodes.find((x) => x.id === id);
    const name = n?.label || id;
    return cons.length
      ? `${name} 的来源改为：${cons.map((c) => c.label).join('、')}`
      : `${name} 的来源被清空（语义层取消接线）`;
  });
}
function captureVersion(source: VersionEntry['source'], extra: string[]) {
  const v: VersionEntry = {
    name: `v${state.versions.length + 1}`,
    time: fmtTime(Date.now()), ts: Date.now(),
    source, nodeCount: countNodes(state.project.root), viewCount: 1 + subtreeCount(state.project.root),
    changes: [...overrideChanges(), ...extra],
  };
  state.versions.push(v);
  pushLog(source === 'finalize' ? 'finalize' : 'ai', `生成${source === 'finalize' ? '定稿' : 'AI 建议'}版本「${v.name}」 · ${v.nodeCount} 节点`);
  updateSideBadges();
  return v;
}
function subtreeCount(root: IRView): number {
  let c = 0;
  const walk = (v: IRView) => v.nodes.forEach((n) => { if (n.children) { c++; walk(n.children); } });
  walk(root);
  return c;
}
function openSubView(tab: SubViewTab) {
  state.svTab = tab;
  canvasEl.style.display = 'none';
  subviewEl.hidden = false;
  renderSubviewInto();
  document.querySelectorAll<HTMLElement>('.dslw-nav-item').forEach((item) =>
    item.classList.toggle('active', item.dataset.nav === tab));
}
function showSandbox() {
  state.svTab = 'sandbox';
  canvasEl.style.display = '';
  subviewEl.hidden = true;
  document.querySelectorAll<HTMLElement>('.dslw-nav-item').forEach((item) =>
    item.classList.toggle('active', item.dataset.nav === 'sandbox'));
}
function renderSubviewInto() {
  if (state.svTab === 'sandbox') return;
  subviewEl.innerHTML = renderSubview(state.svTab, subviewCtx());
  icons();
  const copyBtn = subviewEl.querySelector<HTMLButtonElement>('#sv-copy');
  if (copyBtn) copyBtn.addEventListener('click', () => {
    const code = subviewEl.querySelector<HTMLElement>('.dslw-sv-code')?.textContent || '';
    navigator.clipboard?.writeText(code).then(() => toast('DSL 快照已复制到剪贴板', 'copy')).catch(() => toast('复制失败', 'circle-x'));
  });
}
function updateSideBadges() {
  const count = issuesCount(state.project.root, state.probes, state.contract);
  const countEl = $('#side-issue-count');
  if (countEl) countEl.textContent = String(count);
  const verEl = $('.dslw-nav-item[data-nav="history"] .dslw-nav-badge-num');
  if (verEl) verEl.textContent = String(state.versions.length);
  const probeEl = $('.dslw-nav-item[data-nav="probe"] .dslw-nav-badge-num');
  if (probeEl) probeEl.textContent = String(state.probes.length);
  const contractEl = $('.dslw-nav-item[data-nav="contract"] .dslw-nav-badge-num');
  if (contractEl) contractEl.textContent = String(state.contract.length);
}

/* ================= 卡片局部埋点（运行时局部探针） ================= */
function probeOf(nodeId: string): Probe | undefined {
  return state.probes.find((p) => p.nodeId === nodeId);
}
// 运行时契约：该卡的活文档（静态基线 + 探针回写）。卡面据此展示"实时跑什么"
function contractOf(nodeId: string): ContractEntry | undefined {
  return state.contract.find((c) => c.nodeId === nodeId);
}
function toggleProbe(nodeId: string) {
  const n = currentView().nodes.find((x) => x.id === nodeId);
  if (!n) return;
  const exist = probeOf(nodeId);
  if (exist) {
    state.probes = state.probes.filter((p) => p.id !== exist.id);
    pushLog('probe-remove', `拔除探针：${exist.nodeLabel}（已观测 ${exist.runs} 次）`);
    toast(`已拔除探针 · ${n.label}`, 'eye-off');
  } else {
    const probe: Probe = {
      id: `pr${++state.probeSeq}`, nodeId, nodeLabel: n.label,
      viewId: currentView().id, addedAt: Date.now(), addedAtStr: fmtTime(Date.now()),
      addedBy: 'user', runs: 0,
    };
    state.probes.push(probe);
    pushLog('probe-add', `埋设探针：${n.label} · 只观测它的数据流`);
    toast(`已埋探针 · ${n.label}`, 'scan');
  }
  renderNodes();
  renderConnections(); // 卡片重渲染后连线高亮还在（selectedId 保留）
  if (state.selectedId === nodeId) renderPanel();
  renderSubviewInto();
  updateSideBadges();
}
// 全项目(含子图)按 id 找节点，供探针读取真实 runtime
function findNodeById(id: string): IRNode | undefined {
  const walk = (v: IRView): IRNode | undefined => {
    for (const n of v.nodes) { if (n.id === id) return n; if (n.children) { const f = walk(n.children); if (f) return f; } }
    return undefined;
  };
  return walk(state.project.root);
}
// LLM 自动触发埋点：运行轨迹里出现 unexpected(疑似 bug) 的卡，自动挂 LLM 探针防忘拔
function seedAutoProbes() {
  const walk = (v: IRView) => v.nodes.forEach((n) => {
    if (n.runtime?.trace?.some((s) => s.severity === 'unexpected') && !state.probes.some((p) => p.nodeId === n.id)) {
      state.probes.push({
        id: `pr${++state.probeSeq}`, nodeId: n.id, nodeLabel: n.label,
        viewId: v.id, addedAt: Date.now(), addedAtStr: fmtTime(Date.now()),
        addedBy: 'llm', runs: 0,
      });
      pushLog('probe-add', `LLM 自动埋探针：${n.label} · 运行轨迹含 unexpected（疑似 bug，@埋点忘拔自检）`);
    }
    if (n.children) walk(n.children);
  });
  walk(state.project.root);
}
// 运行一次"观测"：读取该卡的真实 runtime 数据名 + 沿真实轨迹推进汇报本次事件
function runProbe(probeId: string) {
  const probe = state.probes.find((p) => p.id === probeId);
  if (!probe) return;
  const n = findNodeById(probe.nodeId);
  const rt = n?.runtime;
  let input: string[] = [];
  let output: string[] = [];
  if (rt && (rt.receives?.length || rt.emits?.length)) {
    input = rt.receives || [];
    output = rt.emits || [];
  } else {
    // 无 runtime 数据名的卡，退回用边邻居标签描述流量
    const view = (state.stack.find((v) => v.id === probe.viewId) || currentView());
    const flow = view.edges.filter((e) => e.kind === 'flow' || e.kind === 'cross');
    const byId = new Map(view.nodes.map((x) => [x.id, x]));
    input = flow.filter((e) => e.to === probe.nodeId)
      .map((e) => byId.get(e.from)?.label || e.from)
      .filter((v, i, a) => a.indexOf(v) === i);
    output = flow.filter((e) => e.from === probe.nodeId)
      .map((e) => byId.get(e.to)?.label || e.to)
      .filter((v, i, a) => a.indexOf(v) === i);
  }
  probe.runs += 1;
  probe.observed = { input, output };
  // 真实可重放轨迹：按已观测次数循环推进（一圈结束回到开头继续），汇报本次事件
  if (rt?.trace?.length) probe.lastEvent = rt.trace[(probe.runs - 1) % rt.trace.length];
  const ev = probe.lastEvent;
  const evNote = ev
    ? (ev.outcome === 'ok' ? `✓ ${ev.label}` : ev.outcome === 'panic' ? `✗ panic · ${ev.label}` : `△ ${ev.errorCode} · ${ev.label}`)
    : '';
  pushLog(isResidual(probe) ? 'probe-residual' : 'probe-run',
    `${probe.nodeLabel}：第 ${probe.runs} 次观测 · 入 ${input.join('、') || '—'} 出 ${output.join('、') || '—'}` + (evNote ? ` · ${evNote}` : '') + (isResidual(probe) ? '（已超阈，疑似忘拔）' : ''));
  renderNodes();
  if (state.selectedId === probe.nodeId) renderPanel();
  // 埋点自动回写运行时契约：把本次观测到的入/出数据名 + 轨迹事件沉淀进活文档（单向投影）
  const ce = applyProbeObservation(state.contract, probe, input, output, probe.lastEvent);
  if (ce) pushLog('contract', `运行时契约回写：${ce.label} · 入 ${ce.input.join('、') || '—'} 出 ${ce.output.join('、') || '—'}${ce.evidence} 次证据${ce.events.some((e) => e.severity === 'unexpected') ? ' · 轨迹含疑似bug' : ''}`);
  renderSubviewInto();
  updateSideBadges();
  playProbeFx(probe.nodeId, input, output); // 探针可视化投影：令牌沿数据流边流动 + 数据名标签
  toast(`探针观测 #${probe.runs} · ${probe.nodeLabel}：入 ${input.join('、') || '—'} / 出 ${output.join('、') || '—'}` + (evNote ? ` | ${evNote}` : ''), 'activity');
}
// 一键收尾残留：批量拔除所有超阈值未拔的探针
function batchRemoveResidual() {
  const removed = state.probes.filter(isResidual);
  if (!removed.length) return;
  state.probes = state.probes.filter((p) => !isResidual(p));
  pushLog('probe-remove', `一键收尾：拔除 ${removed.length} 个残留探针（${removed.map((r) => r.nodeLabel).join('、')}）`);
  toast(`已拔除 ${removed.length} 个残留探针`, 'broom');
  renderNodes();
  renderSubviewInto();
  updateSideBadges();
  if (state.selectedId && removed.some((r) => r.nodeId === state.selectedId)) renderPanel();
}
function removeProbe(probeId: string) {
  const p = state.probes.find((x) => x.id === probeId);
  if (!p) return;
  state.probes = state.probes.filter((x) => x.id !== probeId);
  pushLog('probe-remove', `拔除探针：${p.nodeLabel}（已观测 ${p.runs} 次）`);
  renderSubviewInto();
  renderNodes();
  updateSideBadges();
}

/* ================= 版本历史：运行时契约快照 + 两版差异对比 ================= */
// 把当前运行时契约快照成一个「定稿」新版本，沉到版本历史供两版 diff
function snapshotContract() {
  const next = state.versions.length + 1;
  const name = `v${next}`;
  state.versions.push({
    name, time: fmtTime(Date.now()), ts: Date.now(), source: 'finalize',
    nodeCount: countNodes(state.project.root), viewCount: 1 + subtreeCount(state.project.root),
    changes: [`快照运行时契约：${state.contract.length} 张功能卡归档`],
    contract: structuredClone(state.contract), // 深拷贝，避免后续探针回写污染快照
  });
  const learned = state.contract.filter((c) => c.evidence > 0).length;
  pushLog('finalize', `定稿快照 ${name}：运行时契约 ${state.contract.length} 张（其中 ${learned} 张已探针观测回写）`);
  toast(`已快照当前运行时契约 → ${name}`, 'camera');
  updateSideBadges();
  renderSubviewInto();
  icons();
}
// 读取版本历史里选中的两份快照，渲染差异到对比区
function runContractDiff() {
  const aSel = $('#sv-cmp-a') as HTMLSelectElement | null;
  const bSel = $('#sv-cmp-b') as HTMLSelectElement | null;
  const out = $('#sv-cmp-out');
  if (!aSel || !bSel || !out) return;
  const va = state.versions.find((v) => v.ts === Number(aSel.value));
  const vb = state.versions.find((v) => v.ts === Number(bSel.value));
  if (!va || !vb) { out.innerHTML = `<div class="dslw-sv-cmphint">所选版本缺契约快照。</div>`; return; }
  out.innerHTML = contractDiffHtml(va.contract || [], vb.contract || []);
  icons();
}

/* ================= 沙盘节点 ================= */
function nodeHtml(n: IRNode): string {
  const sel = n.id === state.selectedId ? 'selected' : '';
  const drill = n.children
    ? `<button class="dslw-node-drill" data-drill="${n.id}" title="展开子图">${n.children.nodes.length} 项<i data-lucide="chevron-right"></i></button>`
    : `<span class="dslw-node-footer-plain">${n.statusText}</span>`;
  // 统一复用系统浅色卡片款式（mock 同款）；数据自带模块色降级为顶部主题色条。
  // 宽度收敛到紧凑尺寸：真实 DSL 容器宽(几百~900)会让卡片变超长条，钳到正常大小。
  const cardW = Math.min(n.w, 240);
  const styleBits: string[] = [`left:${n.x}px`, `top:${n.y}px`, `width:${cardW}px`];
  const style = ` style="${styleBits.join(';')}"`;
  const accentBar = n.style?.accent
    ? `<div class="dslw-node-accent" style="background:${n.style.accent}"></div>`
    : '';
  const pro = producerOf(n);
  const cons = effectiveSources(n);
  const danglingCons = cons.filter((c) => !nodeInView(c.id));
  const flowChips = (pro || cons.length)
    ? `<div class="dslw-node-flow">
        ${pro ? `<span class="dslw-node-pro" title="产出名 · 被 ${effectiveConsumersOf(n.id).length} 处消费，靠名字匹配"><i data-lucide="log-out"></i>${esc(pro.name)}</span>` : ''}
        ${cons.length ? `<span class="dslw-node-con${danglingCons.length ? ' dslw-node-con-invalid' : ''}" data-src-open="${n.id}" title="点我编辑来源 · ${cons.map((c) => c.label).join('、')}${danglingCons.length ? '（含悬空来源）' : ''}"><i data-lucide="log-in"></i>${cons.length} 来源</span>` : ''}
      </div>`
    : '';
  // ① 端口形状标签：static 契约信息，提炼 shapes 的字段名（in/out）
  const sh = shapeLabel(n.shapes);
  const shapeTag = (sh.in || sh.out)
    ? `<div class="dslw-node-shapes">${sh.in ? `<span class="dslw-node-shape in" title="输入形状"><i data-lucide="arrow-down-right"></i>${esc(sh.in)}</span>` : ''}${sh.out ? `<span class="dslw-node-shape out" title="输出形状"><i data-lucide="arrow-up-right"></i>${esc(sh.out)}</span>` : ''}</div>`
    : '';
  // ② 局部埋点：有探针的卡显示被动徽标；选中卡显示可操作的 埋/拔 动作（卡片选点埋点）
  const probe = probeOf(n.id);
  const probeBadge = probe
    ? `<span class="dslw-node-probe-badge ${probe.runs >= RESIDUAL_THRESHOLD ? 'residual' : ''}" title="${probe.runs >= RESIDUAL_THRESHOLD ? '残留探针：已超阈值未拔除，疑忘拔' : `已观测 ${probe.runs} 次`}"><i data-lucide="${probe.runs >= RESIDUAL_THRESHOLD ? 'alert-triangle' : 'eye'}"></i>${probe.runs} 次</span>`
    : '';
  const probeAction = n.id === state.selectedId
    ? `<button class="dslw-node-probe-btn ${probe ? 'on' : ''}" data-probe-toggle="${n.id}" title="${probe ? '拔除探针' : '埋设局部探针，只观测该节点数据流'}"><i data-lucide="${probe ? 'eye-off' : 'scan'}"></i>${probe ? '拔探针' : '埋探针'}</button>`
    : '';
  // ③ 运行时契约：这张卡"实时跑什么"（活文档：静态基线 + 探针观测回写）
  const ce = contractOf(n.id);
  const hasBugUnexp = !!ce && ce.events.some((e) => e.severity === 'unexpected');
  // 异常哨兵：卡右上角红标，标识运行轨迹疑似 bug（已置顶问题清单）
  const bugBadge = hasBugUnexp
    ? `<span class="dslw-node-bug" title="运行轨迹疑似 bug —— 已置顶问题清单"><i data-lucide="alert-octagon"></i><b>疑bug</b></span>`
    : '';
  const rtChip = (ce && (ce.api || ce.evidence > 0 || ce.events.some((e) => e.severity === 'unexpected')))
    ? `<div class="dslw-node-rt${ce.events.some((e) => e.severity === 'unexpected') ? ' has-bug' : ''}" title="${ce.evidence > 0 ? '探针观测回写 · ' + ce.evidence + ' 次证据: ' : '运行时契约 · '}入 ${ce.input.join('、') || '—'} 出 ${ce.output.join('、') || '—'}">
        <i data-lucide="${ce.events.some((e) => e.severity === 'unexpected') ? 'alert-triangle' : 'activity'}"></i>
        ${ce.api ? `<span class="api">${esc(ce.api)}</span>` : ''}
        ${ce.evidence > 0 ? `<span class="ev">观测${ce.evidence}次</span>` : ''}
        ${ce.events.some((e) => e.outcome !== 'ok') ? `<span class="bug">轨迹异常</span>` : ''}
      </div>`
    : '';
  return `<div class="dslw-node ${sel}" data-id="${n.id}"${style}>
    ${accentBar}
    <span class="dslw-node-port in"></span>
    <span class="dslw-node-port out"></span>
    ${bugBadge}
    ${probeBadge}
    <div class="dslw-node-status"><span class="dslw-status-dot ${statusKindOf[n.status]}"></span><span class="dslw-status-text ${statusKindOf[n.status]}${n.status === 'focus' ? ' focus-text' : ''}">${n.statusText}</span></div>
    <div class="dslw-node-title-row"><div class="dslw-node-icon"><i data-lucide="${iconFor(n)}"></i></div><div class="dslw-node-name">${esc(n.label)}</div></div>
    <div class="dslw-node-desc"><span class="dslw-node-role">${esc(n.role)}</span>${esc(n.panel?.subtitle || n.statusText)}</div>
    ${flowChips}
    ${shapeTag}
    ${rtChip}
    <div class="dslw-node-footer">${drill}${probeAction}</div>
  </div>`;
}
function renderNodes() {
  nodesLayer.innerHTML = currentView().nodes.map((n) => nodeHtml(n)).join('');
  icons();
  measureHeights();
  avoidVerticalOverlap();
}
function measureHeights() {
  nodesLayer.querySelectorAll<HTMLElement>('.dslw-node').forEach((nd) => {
    const id = nd.dataset.id!;
    state.heights.set(id, nd.offsetHeight);
  });
}
// 二次提炼 · 自动避让：真实 DSL 声明高度常小于卡片实际渲染高度(内容撑开)，
// 同列相邻卡片若上下重叠则把下方节点下推到上方底部 + 间距，消除"叠一起"。
function avoidVerticalOverlap() {
  const nodes = currentView().nodes.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const lanes = new Map<number, number>(); // 按列(x)追踪已占用底部
  const spacing = 16;
  for (const n of nodes) {
    const h = state.heights.get(n.id) ?? n.h;
    const bottom = lanes.get(Math.round(n.x)) ?? 0;
    if (n.y < bottom) {
      n.y = bottom + spacing;
      state.pos.set(n.id, { x: n.x, y: n.y });
      const el = nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${n.id}"]`);
      if (el) el.style.top = n.y + 'px';
    }
    lanes.set(Math.round(n.x), n.y + h);
  }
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
// 差异卡片一键跳回沙盘：重建从根到目标卡所在视图的导航栈，选中并聚焦该卡
function jumpToNode(nodeId: string, nodeLabel?: string) {
  // 从根走到底，收集「根 → … → 目标视图」的视图路径；每段 crumb 记录子图 id + 宿主卡名
  const path: { view: IRView; crumb?: { id: string; label: string } }[] = [];
  const walk = (v: IRView, crumb?: { id: string; label: string }): boolean => {
    if (v.nodes.some((n) => n.id === nodeId)) { path.push({ view: v, crumb }); return true; }
    for (const n of v.nodes) {
      if (n.children && walk(n.children, { id: n.children.id, label: n.label })) {
        path.push({ view: v, crumb }); return true;
      }
    }
    return false;
  };
  if (!walk(state.project.root)) return; // 找不到该卡（快照里已删除的节点），忽略
  path.reverse();
  const leaf = path[path.length - 1];
  state.stack = path.map((p) => p.view);
  state.crumbs = path.filter((p) => p.crumb).map((p) => p.crumb!);
  state.pos = new Map(leaf.view.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  state.selectedId = '';
  showSandbox();                                   // 从版本历史切回沙盘
  renderAll();                                     // 在当前视图栈下重建沙盘
  selectNode(nodeId, { suppressToast: true });     // 选中该卡（高亮 + 面板）
  focusOn(nodeId);                                 // 聚焦居中放大
  applyViewMode('detail');
  toast(`已定位到变化的卡：${nodeLabel || findNodeById(nodeId)?.label || nodeId}`, 'locate-fixed');
}
function loadProject(p: IRProject, fromCrumbsReset = false) {
  state.project = p;
  // 语义来源覆盖是当前视图的临时编辑，切换数据源即作废
  state.sourceOverrides = new Map();
  state.stack = [p.root];
  state.crumbs = [];
  state.selectedId = '';
  state.pos = new Map(p.root.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  seedAutoProbes(); // LLM 自动埋点：运行轨迹含 unexpected 的卡默认挂探针
  state.contract = buildContract(p.root); // 运行时契约台帐：重建静态基线（不写回原始 DSL）
  renderAll();
  applyViewMode('global');
  $(`.dslw-project-name`)!.textContent = p.title;
  updateSideBadges();
  if (!fromCrumbsReset) {
    pushLog('data', `数据源切换至「${p.title}」 · ${countNodes(p.root)} 节点`);
    toast(`已切换到「${p.title}」 · ${p.datasource}`, 'database');
  }
}

/* ================= 右侧面板（IR） ================= */
function renderPanel() {
  const n = currentView().nodes.find((x) => x.id === state.selectedId);
  if (!n) { panel.innerHTML = `<div class="dslw-panel-body"><div class="dslw-empty">点击一个节点查看详情、问题与参数。</div></div>`; return; }
  const p: IRPanel = n.panel || emptyPanel(n);
  // V2 · 数据流埋点：本节点的产出/来源（免连线，想深究才看明细）
  const proP = producerOf(n);
  const proCons = effectiveConsumersOf(n.id);
  const consP = effectiveSources(n);
  const hasFlow = !!(state.reg && (state.reg.names.length > 0 || consP.length > 0));
  const flowBlock = hasFlow
    ? `<div class="dslw-flowcard">
        ${proP ? `<div class="dslw-flowcard-t"><i data-lucide="log-out"></i>产出名 <b>${esc(proP.name)}</b> · ${proCons.length} 处消费</div>${proCons.length ? proCons.map((c) => `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">${esc(c.label)}</span><span class="dslw-flowcard-via">${esc(c.via)}</span></div>`).join('') : `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">暂无消费方</span></div>`}` : ''}
        <div class="dslw-flowcard-t" style="margin-top:${proP ? '4px' : '0'}"><i data-lucide="log-in"></i>来源<button class="dslw-flowcard-edit" data-src-open="${n.id}"><i data-lucide="pencil"></i>编辑来源</button></div>
        ${consP.length ? consP.map((c) => `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">${esc(c.label)}</span><span class="dslw-flowcard-via">${esc(c.via)}</span></div>`).join('') : `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">暂无来源 · 开编辑从注册表接线</span></div>`}
      </div>`
    : '';
  // 局部埋点控制块：埋/拔 + 运行观测（模拟），含上一次观测的数据名明细
  const probe = probeOf(n.id);
  const probeBlock = `<div class="dslw-flowcard" style="border-left-color:var(--dslw-warning)">
    <div class="dslw-flowcard-t"><i data-lucide="activity"></i>局部探针
      <button class="dslw-flowcard-edit" data-probe-toggle="${n.id}">${probe ? '拔除探针' : '埋设探针'}</button>
      ${probe ? `<button class="dslw-flowcard-edit" data-probe-run="${probe.id}"><i data-lucide="play"></i>运行观测</button>` : ''}
    </div>
    ${probe
      ? `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">已观测 <b style="color:var(--dslw-warning-text)">${probe.runs}</b> 次</span><span class="dslw-flowcard-via">${probe.runs >= RESIDUAL_THRESHOLD ? '⚠ 疑似忘拔' : '正常'}</span></div>`
      + `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">入：${probe.observed?.input.join('、') || '—'}</span></div>`
      + `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">出：${probe.observed?.output.join('、') || '—'}</span></div>`
      : `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">只观测这一张卡的入/出数据名，不影响其它卡片</span></div>`}
  </div>`;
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
      ${probeBlock}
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
  pushLog('issue', `${msg}（${issueEl.querySelector('.dslw-issue-title')?.textContent || '问题'}）`);
  updateSideBadges();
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

/* ================= 来源接线编辑器（V2 · 语义层改来源） ================= */
function openSourceEditor(nodeId: string) {
  state.srcEditNode = nodeId;
  renderSourceEditor();
  openSourceEditorEl.hidden = false;
  srcBackdrop.classList.add('is-open');
}
function closeSourceEditor() {
  state.srcEditNode = '';
  openSourceEditorEl.hidden = true;
  srcBackdrop.classList.remove('is-open');
}
function renderSourceEditor() {
  const n = state.srcEditNode ? nodeInView(state.srcEditNode) : undefined;
  if (!n) { closeSourceEditor(); return; }
  const srcs = effectiveSources(n);
  const cands = candidateProducers().filter((c) => c.id !== n.id && !srcs.some((s) => s.id === c.id));
  const hasOverride = state.sourceOverrides.has(n.id);
  const dangling = srcs.filter((s) => !nodeInView(s.id));

  const list = srcs.length
    ? srcs.map((s, i) => {
        const invalid = !nodeInView(s.id);
        return `<div class="dslw-src-item ${invalid ? 'invalid' : ''}">
            <span class="dslw-src-idx">#${i + 1}</span>
            <span class="dslw-src-label">${esc(s.label)}</span>
            <span class="dslw-src-via">${esc(s.via)}</span>
            <span class="dslw-src-tag">${invalid ? '悬空 · 拒' : '已接'}</span>
            <button class="dslw-src-remove" data-rm="${esc(s.id)}" title="移除来源"><i data-lucide="x"></i></button>
          </div>`;
      }).join('')
    : `<div class="dslw-src-empty">暂无来源 —— 从下方注册表候选里接一个进来说明「它吃什么」</div>`;

  const opts = cands.length
    ? cands.map((c) => `<option value="${esc(c.id)}">${esc(c.name)} ← ${esc(c.label)}</option>`).join('')
    : `<option value="" disabled>暂无可接线来源</option>`;

  openSourceEditorEl.innerHTML = `
    <div class="dslw-srcedit-head">
      <i data-lucide="plug-zap"></i>
      <div>
        <div class="dslw-srcedit-title">来源接线 · ${esc(n.label)}</div>
        <div class="dslw-srcedit-sub">语义层改来源，不碰连线 · 即时用注册表两规则校验（悬空 / 重名标红拒通）</div>
      </div>
      <button class="dslw-srcedit-close" id="src-close" title="关闭"><i data-lucide="x"></i></button>
    </div>
    <div class="dslw-srcedit-body">
      <div class="dslw-srcedit-sec-label">当前来源（${srcs.length}）<button class="dslw-srcedit-reset" id="src-reset" ${hasOverride ? '' : 'disabled'}>${hasOverride ? '重置为 DSL 解析' : '未做本地覆盖'}</button></div>
      <div class="dslw-src-list" id="src-list">${list}</div>
      <div class="dslw-srcedit-sec-label">从注册表接线（候选产出名）</div>
      <div class="dslw-src-add-row">
        <select class="dslw-src-select" id="src-select">${opts}</select>
        <button class="dslw-src-add" id="src-add" ${cands.length ? '' : 'disabled'}><i data-lucide="plus"></i>接线</button>
      </div>
      <div class="dslw-src-hint" id="src-hint"><i data-lucide="info"></i>${dangling.length ? `${dangling.length} 个来源为悬空引用（已标红），需移除或重接` : '选择候选后即时校验'}</div>
    </div>
    <div class="dslw-srcedit-foot">
      <button class="dslw-srcedit-btn primary" id="src-done">完成</button>
    </div>`;
  icons();

  $('#src-close')!.addEventListener('click', closeSourceEditor);
  $('#src-done')!.addEventListener('click', closeSourceEditor);
  $('#src-reset')!.addEventListener('click', () => applySourceReset(n.id));
  $('#src-add')!.addEventListener('click', () => applySourceAdd(n.id));
  $('#src-select')!.addEventListener('change', () => renderSourceHint(n.id));
  openSourceEditorEl.querySelectorAll<HTMLElement>('.dslw-src-remove').forEach((b) =>
    b.addEventListener('click', () => applySourceRemove(n.id, b.dataset.rm!)));
  renderSourceHint(n.id);
}
function renderSourceHint(sourceNodeId: string) {
  const n = nodeInView(sourceNodeId);
  const hint = $('#src-hint');
  if (!n || !hint) return;
  const sel = $('#src-select') as HTMLSelectElement;
  const pid = sel.value;
  const cand = pid ? candidateProducers().find((c) => c.id === pid) : undefined;
  if (!pid || !cand) return; // 未选择时保持中性提示
  const v = validateSource(sourceNodeId, { id: cand.id, label: cand.label }, cand.name);
  hint.classList.toggle('ok', v.ok);
  hint.classList.toggle('err', !v.ok);
  hint.innerHTML = (v.ok ? `<i data-lucide="circle-check"></i>` : `<i data-lucide="circle-x"></i>`) + esc(v.msg);
  icons();
}
function applySourceAdd(sourceNodeId: string) {
  const n = nodeInView(sourceNodeId);
  const sel = $('#src-select') as HTMLSelectElement;
  if (!n || !sel.value) return;
  const cand = candidateProducers().find((c) => c.id === sel.value);
  if (!cand) return;
  const v = validateSource(sourceNodeId, { id: cand.id, label: cand.label }, cand.name);
  if (!v.ok) { toast(v.msg, 'circle-x'); renderSourceHint(sourceNodeId); return; }
  const next = [...effectiveSources(n), { id: cand.id, label: cand.label, via: cand.name }];
  setOverride(sourceNodeId, next);
  pushLog('source-add', `${n.label} 新增来源 ← ${cand.label}（${cand.name}）`);
  toast(`已接线：${n.label} ← ${cand.label}（${cand.name}）`, 'plug-zap');
}
function applySourceRemove(sourceNodeId: string, producerId: string) {
  const n = nodeInView(sourceNodeId);
  if (!n) return;
  const next = effectiveSources(n).filter((s) => s.id !== producerId);
  setOverride(sourceNodeId, next);
  pushLog('source-remove', `${n.label} 移除来源（原 ${producerId}）`);
  toast('已移除来源', 'unplug');
}
function applySourceReset(sourceNodeId: string) {
  const n = nodeInView(sourceNodeId);
  if (!n) return;
  state.sourceOverrides.delete(sourceNodeId);
  refreshNow();
  renderSourceEditor();
  pushLog('source-reset', `${n.label} 来源重置为 DSL 解析`);
  toast(`「${n.label}」来源已重置为 DSL 解析`, 'rotate-ccw');
}

/* ================= 事件绑定 ================= */
function bindStatic() {
  $('#zoom-in')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom * 1.15); applyTransform(); });
  $('#zoom-out')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom / 1.15); applyTransform(); });

  $('#view-toggle')!.querySelectorAll<HTMLElement>('.dslw-seg-btn').forEach((b) =>
    b.addEventListener('click', () => applyViewMode(b.dataset.view as 'global' | 'detail')));

  $('#ai-regenerate')!.addEventListener('click', () => {
    toast('AI 正在重新生成 DSL…', 'sparkles');
    pushLog('ai', 'AI 开始重新生成 DSL（结构层建议）');
    setTimeout(() => {
      captureVersion('ai', ['AI 建议重新编排部分功能簇与数据流']);
      toast('重新生成完成，已生成 AI 建议版本', 'check');
    }, 1400);
  });
  $('#sync-finalize')!.addEventListener('click', () => {
    if (!state.safeMode) { toast('安全模式已关闭：已直接回写代码', 'check'); return; }
    captureVersion('finalize', ['来源接线已并入定稿版本']);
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

  // 来源接线编辑器：点节点卡片「来源」chip / 面板「编辑来源」按钮弹出
  document.addEventListener('click', (e) => {
    const src = (e.target as HTMLElement).closest<HTMLElement>('[data-src-open]');
    if (!src) return;
    e.stopPropagation();
    const nodeId = src.dataset.srcOpen!;
    if (state.selectedId !== nodeId) selectNode(nodeId, { suppressToast: true });
    openSourceEditor(nodeId);
  });
  // 局部埋点：埋/拔（卡片与面板共用 data-probe-toggle）+ 运行观测 + 台账里拔除/一键收尾
  document.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-probe-toggle]');
    const r = (e.target as HTMLElement).closest<HTMLElement>('[data-probe-run]');
    const rm = (e.target as HTMLElement).closest<HTMLElement>('[data-probe-remove]');
    const rmr = (e.target as HTMLElement).closest<HTMLElement>('[data-probe-remove-residual]');
    if (t) { e.stopPropagation(); toggleProbe(t.dataset.probeToggle!); }
    else if (r) { e.stopPropagation(); runProbe(r.dataset.probeRun!); }
    else if (rm) { e.stopPropagation(); removeProbe(rm.dataset.probeRemove!); }
    else if (rmr) { e.stopPropagation(); batchRemoveResidual(); }
  });
  // 版本历史：快照当前运行时契约 + 两版本契约 diff + 差异卡片一键跳回沙盘定位
  document.addEventListener('click', (e) => {
    const snap = (e.target as HTMLElement).closest<HTMLElement>('#sv-snap');
    const cmp = (e.target as HTMLElement).closest<HTMLElement>('#sv-cmp-btn');
    const jump = (e.target as HTMLElement).closest<HTMLElement>('[data-node-jump]');
    if (snap) { e.stopPropagation(); snapshotContract(); }
    else if (cmp) { e.stopPropagation(); runContractDiff(); }
    else if (jump) { e.stopPropagation(); jumpToNode(jump.dataset.nodeJump!, jump.dataset.nodeLabel); }
  });
  srcBackdrop.addEventListener('click', closeSourceEditor);

  document.querySelectorAll<HTMLElement>('.dslw-nav-item').forEach((item) =>
    item.addEventListener('click', () => {
      const nav = item.dataset.nav as SubViewTab;
      if (nav === 'sandbox') showSandbox();
      else openSubView(nav);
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
  // 卡片上的「埋/拔探针」动作直接处理，避免 selectNode 重建 DOM 使 click 落空
  const probeBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-probe-toggle]');
  if (probeBtn) {
    e.preventDefault();
    e.stopPropagation();
    toggleProbe(probeBtn.dataset.probeToggle!);
    return;
  }
  // 卡片上的「展开子图」按钮同样处理：避免 selectNode 重建 DOM 使 click 落空
  const drillBtn = (e.target as HTMLElement).closest<HTMLElement>('.dslw-node-drill');
  if (drillBtn) {
    e.preventDefault();
    e.stopPropagation();
    drill(drillBtn.dataset.drill!);
    return;
  }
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
  try { nodeEl.setPointerCapture(e.pointerId); } catch { /* selectNode 已重建 DOM，指针移除后捕获无意义 */ }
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
  // 基线版本：当前真实 DSL 快照，作为版本历史的第一条
  state.versions.push({
    name: 'v1', time: fmtTime(Date.now()), ts: Date.now(), source: 'baseline',
    nodeCount: countNodes(state.project.root), viewCount: 1 + subtreeCount(state.project.root),
    changes: ['基线快照：真实 design-canvas DSL 归一化导入'],
    contract: structuredClone(state.contract), // 基线契约快照，供版本差异对比
  });
  updateSideBadges();
}

/* ================= 验收/自测钩子 =================
   仅暴露给自动化验证脚本（verify_*.py）与人工验收，不参与业务路径。
   seedBugDemo()：给首张契约卡注入一条 unexpected 轨迹，复现场景检验
   异常哨兵红角标 / 问题清单置顶「疑似bug」。真实数据无疑似bug时哨兵休眠、不误报。 */
(window as any).__dslwContract = {
  state,
  buildContract, applyProbeObservation, renderAll,
  seedBugDemo(): boolean {
    const c = state.contract[0];
    if (!c) return false;
    applyProbeObservation(state.contract, {
      nodeId: c.nodeId, nodeLabel: c.label, addedBy: 'llm',
    } as Probe, c.input, c.output,
      { outcome: 'error', errorCode: 'E_DEMO', label: '注入演示疑似bug', severity: 'unexpected' });
    renderAll();
    return true;
  },
};
init();