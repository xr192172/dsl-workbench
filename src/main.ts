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
  IRNode, IREdge, IRPanel, IRProject, IRView, IRStatus, IRParam, IRGoal, IRNodeDecision, IRIssue,
} from './ir/types';
import { resolveNavSource } from './data/sources';
import { normalizeProject } from './adapter/normalize';
import { API_BASE, resolveLiveSource, resolveLiveSourceFor, listFeatures, getFeatureMeta, pickBestFeature, listChanges, approveChange, rejectChange, proposeChange, revealFile, traceExec, gatewayStatus, chatCompletion, checkMonolith, checkArchLayer, importProjectFromFiles, importProjectFromPath, renderArchifyDemo } from './data/api';
import type { ArchifyDemoResult, ArchifyTreeInput } from './data/api';
import { openFnOutline } from './fn_outline';
import { openFnLine } from './fn_line';
import type { TraceStep, FeatureMeta } from './data/api';
import type { CodeChange, GatewayStatus } from './data/api';
import type { DataSource } from './data/sources';
import { buildRegistry, inSources } from './registry';
import type { Registry, DataName, RegistryIssue, Consumer } from './registry';
import {
  renderSubview, countNodes, issuesCount, contractDiffHtml,
} from './views';
import { HEALTH_MODES } from './views';
import type { VersionEntry, SyncEntry, SubViewTab, SubViewContext, HealthReport, HealthModeId } from './views';
import { isResidual, RESIDUAL_THRESHOLD, shapeLabel } from './probe';
import type { Probe } from './probe';
import { buildContract, applyProbeObservation } from './contract';
import type { ContractEntry, ContractEvent } from './contract';
import { initAnnotations, loadNotes, reflowAnchored } from './annotations';
import { validateDSL } from './validation';
import type { DSLValidation } from './validation';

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
// 后端不可达时的空项目占位 —— 前端已不内置任何本地 DSL 快照（Agent-shell 上下文传送带 conveyor 已下掉），
// 画布数据完全依赖后端实时供应，无后端时渲染此空态。
const EMPTY_PROJECT: IRProject = {
  id: 'empty', title: '未连接 design-canvas', status: 'idle', datasource: 'none',
  root: { id: 'empty-root', label: '未连接 design-canvas', width: 1200, height: 800, layout: 'grid', nodes: [], edges: [] },
};
const state = {
  zoom: 1,
  panX: 0,
  panY: 0,
  selectedId: '',
  tab: 'issues' as PanelTab,
  safeMode: true,
  registryOpen: false,
  reg: null as Registry | null,
  // V2 · 来源语义编辑：语义层改来源（不碰连线），本地覆盖 DSL 解析结果
  sourceOverrides: new Map<string, Consumer[]>(),
  srcEditOpen: false,
  srcEditNode: '',
  pos: new Map<string, { x: number; y: number }>(),
  heights: new Map<string, number>(),
  project: EMPTY_PROJECT,
  // 阶段 B · P0 浏览器实时校验：当前数据源的原始 DSL + 校验结果（画布据此标红）
  rawDsl: undefined as unknown | undefined,
  validation: null as DSLValidation | null,
  // 阶段 B · P1 DSL 预览沙盘：原始 DSL 基线（重置恢复用）+ 编辑器脏标记
  dslBase: undefined as unknown | undefined,
  dslBaseProject: undefined as IRProject | undefined,
  dslDirty: false,
  // 阶段 B · P2 数据名引用图谱：当前高亮的数据名 key（= 产出者 id）；null = 未激活
  refName: null as string | null,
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

type PanelTab = 'params' | 'issues' | 'code' | 'io' | 'approve';

/** 当前真实 feature 的代码根目录（src_root），代码审批按 project_dir 定位；离线快照为 null */
let currentProjectDir: string | null = null;
/** 当前真实 feature 名（live 数据源时才有；离线快照为 null）——探针真回放 trace-exec 的服务端定位参数 */
let currentFeature: string | null = null;
/** 「易读(讲解四层导航) / 专业(完整真实 DSL)」模式的数据源：同一四层导航管线，仅喂入原始数据不同 */
let navSourceEntry: DataSource | null = null;
let liveSourceEntry: DataSource | null = null;
/** 代码体检数据：三档阈值各存一份巨石体检（懒加载 + 后台预取），切档位秒切不重扫；架构分层与档位无关只拉一次 */
let health: HealthReport = {
  feature: null,
  active: 'standard',
  modes: {
    strict: { loading: false },
    standard: { loading: false },
    relaxed: { loading: false },
  },
};
/** 最近一次探针真实回放得到的执行轨迹（design-canvas trace-exec 的真实 steps），渲染到面板供验收 */
// 上次真回放的执行轨迹（绑定节点，避免换卡后串台）；null = 无真实轨迹（纯模拟/未运行）
let lastTrace: { nodeId: string; steps: TraceStep[] } | null = null;

/** 已做过「网格排版」的视图 id：只在首次进入时排一次版，拖拽后不再重排 */
const layoutDone = new Set<string>();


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
/** 端点锚点按节点相对几何选择：左右排列 →「源右缘 → 目标左缘」的水平线；
 *  上下排列（x 范围重叠）→「源底缘 → 目标顶缘」的垂直线。
 *  避免旧版「两个端点都取节点左缘中点」——多条边从同一方框左侧进出、视觉挤成一团。 */
function edgePath(e: IREdge): string {
  const byId = new Map(currentView().nodes.map((n) => [n.id, n]));
  const na = byId.get(e.from)!;
  const nb = byId.get(e.to)!;
  const wA = Math.min(na.w, 240), wB = Math.min(nb.w, 240);
  const hA = state.heights.get(na.id) ?? na.h;
  const hB = state.heights.get(nb.id) ?? nb.h;
  const cyA = na.y + hA / 2, cyB = nb.y + hB / 2;
  // 两节点 x 范围是否重叠：重叠 → 上下相邻（垂直锚点）；不重叠 → 左右相邻（水平锚点）
  const xOverlap = nb.x < na.x + wA && na.x < nb.x + wB;
  let ax: number, ay: number, bx: number, by: number;
  if (!xOverlap && nb.x + wB / 2 >= na.x + wA / 2) {
    ax = na.x + wA; ay = cyA; bx = nb.x; by = cyB;          // 目标在右：源右缘 → 目标左缘
  } else if (!xOverlap) {
    ax = na.x; ay = cyA; bx = nb.x + wB; by = cyB;          // 目标在左（回流）：源左缘 → 目标右缘
  } else if (nb.y >= na.y + hA) {
    ax = na.x + wA / 2; ay = na.y + hA; bx = nb.x + wB / 2; by = nb.y; // 目标在下：源底缘 → 目标顶缘
  } else {
    ax = na.x + wA / 2; ay = na.y; bx = nb.x + wB / 2; by = nb.y + hB; // 目标在上：源顶缘 → 目标底缘
  }
  const dx = Math.max(20, Math.min(50, Math.abs(bx - ax) * 0.5));
  return `M${ax},${ay} C${ax + dx},${ay} ${bx - dx},${by} ${bx},${by}`;
}
/* ================= V2 · 免连线数据流 ==============
   不再把功能间交叉线画满底图；依赖靠"数据名匹配"隐式接上。
   想深究才"埋点"：选中某节点时，才亮起它的来源(入边)与去向(出边)。
   contains（树结构）不进 edges，始终干净。
   —— showEdges 例外（L3 实现路径 / L4 文件视图）：默认画出全部数据流边，
   让管线承接 / 文件产出-消费一眼可见；轻量顺序边（light）只保证流水线视觉连续。===== */
function renderConnections() {
  const v = currentView();
  connectionsSvg.setAttribute('width', String(v.width));
  connectionsSvg.setAttribute('height', String(v.height));
  const byId = new Map(v.nodes.map((n) => [n.id, n]));
  const defs = `<defs>
    <marker id="arr-active" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--dslw-connection-active)"/></marker>
  </defs>`;
  let paths = '';
  // 阶段 B · P2 引用图谱：数据名模式亮起该数据名的「产出 → 消费」flow 边（橙/蓝实线带箭头）
  const refD = refData();
  if (v.showEdges) {
    // L3/L4 流水线/文件视图：默认画出所有数据流边（免连线设计的例外）
    v.edges.forEach((e) => {
      if (e.kind === 'contains') return;
      const from = byId.get(e.from), to = byId.get(e.to);
      if (!from || !to || from === to) return;
      if (e.light) {
        // 轻量顺序边：细灰虚线、无箭头，只表达「第 i 步 → 第 i+1 步」的顺序承接
        paths += `<path class="conn-seq" d="${edgePath(e)}"/>`;
        return;
      }
      const isSelected = e.from === state.selectedId || e.to === state.selectedId;
      const cls = 'conn-flow' + (isSelected ? ' sel' : '');
      paths += `<path class="${cls}" d="${edgePath(e)}" marker-end="url(#arr-active)"/>`;
      // 数据名标签：挂在边中点，带白描边避免被底图吃掉
      if (e.label) {
        const mx = (from.x + to.x) / 2;
        const my = (from.y + (state.heights.get(from.id) ?? from.h) / 2 + to.y + (state.heights.get(to.id) ?? to.h) / 2) / 2;
        const label = esc(e.label).replace(/^共件·/, '共件·').slice(0, 22);
        paths += `<text class="conn-label${isSelected ? ' sel' : ''}" x="${mx}" y="${my - 4}" text-anchor="middle">${label}</text>`;
      }
    });
  } else if (refD) {
    const ids = new Set([refD.producer.id, ...refD.consumers.map((c) => c.id)]);
    v.edges.forEach((e) => {
      if (!ids.has(e.from) || !ids.has(e.to)) return;
      if (e.kind !== 'flow' && e.kind !== 'cross') return;
      const from = byId.get(e.from), to = byId.get(e.to);
      if (!from || !to || from === to) return;
      const isOut = e.from === refD.producer.id;
      paths += `<path class="flow-reveal ref${isOut ? ' out' : ' in'}" d="${edgePath(e)}" marker-end="url(#arr-active)"/>`;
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
    // 四层下钻导航（adapter/nav）角色
    intro: 'sparkles', feature: 'puzzle', step: 'workflow', file: 'file-text',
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
    validation: state.validation,
    rawDsl: state.rawDsl,
    health,
  };
}
/** 三档阈值各存一份巨石体检：target 指定拉哪一档（默认当前 active），已缓存直接命中不重扫；
 *  feature 变化 / force 强制重拉当前档；架构分层与档位无关，仅在缺失时拉一次。 */
async function refreshHealth(force = false, target?: HealthModeId): Promise<void> {
  if (!currentFeature) {
    health = { ...health, feature: null, archError: undefined };
    renderSubviewInto();
    return;
  }
  // feature 切换 → 三档 + 架构全部失效，重建为空壳（保留 active 选择）
  if (health.feature !== currentFeature) {
    health = {
      feature: currentFeature,
      active: health.active,
      modes: { strict: { loading: false }, standard: { loading: false }, relaxed: { loading: false } },
    };
  }
  const modeId = target ?? health.active;
  const mode = health.modes[modeId];
  // 该档已有结果且未强制刷新 → 命中缓存，直接复用（点击切档秒切，不重扫不预取）
  if (!force && mode?.monolith) {
    renderSubviewInto();
    return;
  }
  // 该档正在加载中 → 只渲染当前 loading 态，不重复发请求
  if (!force && mode?.loading) {
    renderSubviewInto();
    return;
  }
  const needArch = !health.arch && !health.archError;
  health = {
    ...health,
    feature: currentFeature,
    modes: { ...health.modes, [modeId]: { ...health.modes[modeId], loading: true, error: undefined } },
  };
  renderSubviewInto();
  try {
    const [monolith, arch] = await Promise.all([
      checkMonolith(currentFeature, warnOf(modeId), critOf(modeId)),
      needArch ? checkArchLayer(currentFeature) : health.arch,
    ]);
    const archPatch = needArch ? { arch, archAt: Date.now() } : {};
    health = {
      ...health,
      ...archPatch,
      modes: { ...health.modes, [modeId]: { monolith, runAt: Date.now(), loading: false } },
    };
  } catch (e) {
    health = {
      ...health,
      modes: { ...health.modes, [modeId]: { ...health.modes[modeId], loading: false, error: (e as Error).message || String(e) } },
    };
  }
  renderSubviewInto();
  updateSideBadges();
}
/** 档位 → 阈值线 */
function warnOf(id: HealthModeId): number {
  return HEALTH_MODES.find((m) => m.id === id)?.warn ?? 500;
}
function critOf(id: HealthModeId): number {
  return HEALTH_MODES.find((m) => m.id === id)?.crit ?? 1000;
}
/** 切换阈值档位：只切 active，该档已缓存则秒切；未缓存才点击触发异步拉取（懒加载），绝不预取 */
function switchHealthMode(id: HealthModeId) {
  if (!currentFeature) return;
  if (health.active === id) return;
  health = { ...health, active: id };
  renderSubviewInto();
  if (!health.modes[id]?.monolith) void refreshHealth(false, id);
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

/** 当前项目结构摘要（节点/子图/数据流），喂给 LLM 作重组输入 —— 全部来自真实 IR，非编造 */
function dslStructuralSummary(): string {
  const v = state.project.root;
  const nodes = v.nodes.map((n) => {
    const kids = n.children ? `（子图 ${n.children.nodes.length} 节点）` : '';
    return `- ${n.label} [${n.status}]${kids}`;
  }).join('\n');
  const edges = v.edges.filter((e) => e.kind === 'flow').map((e) => {
    const a = v.nodes.find((x) => x.id === e.from)?.label || e.from;
    const b = v.nodes.find((x) => x.id === e.to)?.label || e.to;
    return `${a} → ${b}${e.label ? `（${e.label}）` : ''}`;
  }).join('\n');
  return `项目：${state.project.title}\n功能节点：\n${nodes}\n数据流：\n${edges || '（无显式数据流边）'}`;
}

/** AI 重新生成 DSL（结构层建议）：先探真实能力，未连接后端 / 未配置 LLM 则禁用并明示，绝不伪造；
 *  可用则调网关 LLM 基于当前 DSL 结构给出真实重组建议，沉淀为 AI 建议版本。 */
async function aiRegenerate() {
  if (!(window as any).__dslwLive?.connected) {
    toast('未连接 design-canvas，AI 重新生成不可用', 'circle-x');
    return;
  }
  let gs: GatewayStatus;
  try {
    gs = await gatewayStatus();
  } catch {
    toast('无法读取 LLM 网关状态（后端未启动？）', 'circle-x');
    return;
  }
  if (!gs.configured) {
    toast('未配置 LLM 供应商（可在网关设置中配置），AI 重新生成不可用', 'circle-x');
    return;
  }
  toast('AI 正在重新生成 DSL…', 'sparkles');
  pushLog('ai', 'AI 开始重新生成 DSL（结构层建议）');
  try {
    const suggestion = await chatCompletion(
      '你是 DSL 可视化工作台的架构顾问。基于用户给出的功能节点与数据流，给出具体、可执行的结构重组建议：功能簇怎么重新分组、数据流怎么重新接线、哪些环节可合并或拆解。只输出建议正文，简洁分条，不输出代码。',
      dslStructuralSummary(),
    );
    captureVersion('ai', [`AI 重新编排建议：${suggestion.slice(0, 200)}${suggestion.length > 200 ? '…' : ''}`]);
    pushLog('ai', `AI 建议已生成（真实 LLM）：${suggestion.slice(0, 120)}${suggestion.length > 120 ? '…' : ''}`);
    toast('重新生成完成，已生成 AI 建议版本', 'check');
  } catch (e) {
    const why = (e as Error).message || String(e);
    pushLog('ai', `AI 重新生成失败：${why}`);
    toast(`AI 生成失败：${why}`, 'circle-x');
  }
}
function openSubView(tab: SubViewTab) {
  state.svTab = tab;
  canvasEl.style.display = 'none';
  subviewEl.hidden = false;
  renderSubviewInto();
  document.querySelectorAll<HTMLElement>('.dslw-nav-item').forEach((item) =>
    item.classList.toggle('active', item.dataset.nav === tab));
  if (tab === 'health') void refreshHealth();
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
    const code = subviewEl.querySelector<HTMLTextAreaElement>('#sv-editor')?.value
      || subviewEl.querySelector<HTMLElement>('.dslw-sv-code')?.textContent || '';
    navigator.clipboard?.writeText(code).then(() => toast('DSL 已复制到剪贴板', 'copy')).catch(() => toast('复制失败', 'circle-x'));
  });
  // 阶段 B · P1 DSL 预览沙盘：编辑 → 防抖实时校验（仅预览标红）；应用/重置
  const editor = subviewEl.querySelector<HTMLTextAreaElement>('#sv-editor');
  if (editor) {
    let t: number | undefined;
    editor.addEventListener('input', () => {
      clearTimeout(t);
      t = window.setTimeout(() => dslPreview(editor.value), 300);
    });
  }
  const applyBtn = subviewEl.querySelector<HTMLButtonElement>('#sv-apply');
  if (applyBtn) applyBtn.addEventListener('click', dslApply);
  const resetBtn = subviewEl.querySelector<HTMLButtonElement>('#sv-reset');
  if (resetBtn) resetBtn.addEventListener('click', dslReset);
  // 代码体检：重新体检（强制重扫当前档）+ 阈值档位切换（懒加载命中缓存，秒切不重扫）
  const runBtn = subviewEl.querySelector<HTMLButtonElement>('#health-run');
  if (runBtn) runBtn.addEventListener('click', () => void refreshHealth(true));
  subviewEl.querySelectorAll<HTMLButtonElement>('[data-health-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.healthMode as HealthModeId;
      if (HEALTH_MODES.some((m) => m.id === id)) switchHealthMode(id);
    }));
}

/* ================= 阶段 B · P1 DSL 预览沙盘 =================
   源码页签直接编辑原始 DSL：防抖实时校验（画布当场标红，仅预览），
   「应用」才把校验通过的 DSL 写入画布（临时覆盖，不写真实文件），「重置」回真实 DSL。 */
function dslPreview(text: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (e) {
    setEditStatus(false, `JSON 语法错误 · 第 ${lineOfError(text, e)} 行：${(e as Error).message.split('\n')[0]}`);
    // 语法错误不覆盖画布标红，保留上一次有效校验
    return;
  }
  const v = validateDSL(parsed);
  // 脏标记用语义比较（忽略缩进格式差异）
  state.dslDirty = JSON.stringify(parsed) !== JSON.stringify(state.rawDsl ?? null);
  state.validation = v;      // 预览：画布当场标红
  renderAll();
  renderValidationBanner();
  updateSideBadges();
  setEditStatus(v.valid, v.valid ? '当前 DSL 校验通过' : `当前 DSL 有 ${v.issues.length} 处问题`);
}
function dslApply() {
  const editor = subviewEl.querySelector<HTMLTextAreaElement>('#sv-editor');
  if (!editor) return;
  let parsed: unknown;
  try { parsed = JSON.parse(editor.value); }
  catch { toast('JSON 语法错误，先修复再应用', 'circle-x'); return; }
  const v = validateDSL(parsed);
  if (!v.valid) { toast(`校验未通过（${v.issues.length} 处问题），先修复再应用`, 'circle-x'); return; }
  const proj = normalizeProject(parsed as any) as IRProject;
  loadProject(proj, false, parsed, false); // 写画布：临时覆盖（不写真实文件，dslBase 基线不变）
  toast('已把编辑后的 DSL 应用到画布（临时覆盖，不写真实文件）', 'play');
  pushLog('data', 'DSL 预览沙盘 · 应用编辑到画布（临时覆盖）');
  renderSubviewInto();
}
function dslReset() {
  if (state.dslBaseProject && state.dslBase !== undefined) {
    loadProject(state.dslBaseProject, true, state.dslBase, false); // 恢复真实 DSL 基线
    toast('已重置为真实 DSL（来自后端/快照）', 'rotate-ccw');
    pushLog('data', 'DSL 预览沙盘 · 重置为真实 DSL');
    renderSubviewInto();
  } else {
    toast('无原始 DSL 可重置', 'circle-x');
  }
}
function setEditStatus(ok: boolean, msg: string) {
  const el = subviewEl.querySelector<HTMLElement>('#sv-editstatus');
  if (!el) return;
  el.className = `dslw-sv-editstatus ${ok ? 'ok' : 'bad'}`;
  el.innerHTML = `<i data-lucide="${ok ? 'shield-check' : 'alert-triangle'}"></i><span>${esc(msg)}</span><span class="dslw-sv-editstatus-hint">编辑实时校验仅预览；「应用」才写画布</span>`;
  icons();
}
function lineOfError(text: string, e: unknown): number {
  const msg = String((e as Error).message);
  const m = msg.match(/line (\d+)/);
  if (m) return Number(m[1]);
  const p = msg.match(/position (\d+)/);
  if (p) return text.slice(0, Number(p[1])).split('\n').length;
  return 1;
}
function updateSideBadges() {
  const count = issuesCount(state.project.root, state.probes, state.contract, state.validation);
  const countEl = $('#side-issue-count');
  if (countEl) countEl.textContent = String(count);
  const verEl = $('.dslw-nav-item[data-nav="history"] .dslw-nav-badge-num');
  if (verEl) verEl.textContent = String(state.versions.length);
  const probeEl = $('.dslw-nav-item[data-nav="probe"] .dslw-nav-badge-num');
  if (probeEl) probeEl.textContent = String(state.probes.length);
  const contractEl = $('.dslw-nav-item[data-nav="contract"] .dslw-nav-badge-num');
  if (contractEl) contractEl.textContent = String(state.contract.length);
  const healthEl = $('.dslw-nav-item[data-nav="health"] .dslw-nav-badge-num');
  if (healthEl) healthEl.textContent = String(health.modes[health.active]?.monolith?.oversized ?? 0);
  updateFooterVersion();
}

/* —— 底部版本条：当前版本 + 最新 AI 建议版本 + 变更数，全部来自真实版本栈 —— */
function updateFooterVersion() {
  const cur = $('#ver-cur'), next = $('#ver-next'), arrow = $('#ver-arrow'), changes = $('#ver-changes');
  if (!cur || !changes) return;
  const vs = state.versions;
  if (!vs.length) {
    cur.textContent = '—';
    changes.textContent = '—';
    if (next) next.textContent = '';
    if (arrow) arrow.hidden = true;
    return;
  }
  const last = vs[vs.length - 1];
  cur.textContent = last.name;
  changes.textContent = `${last.changes.length}处变更`;
  const ai = [...vs].reverse().find((v) => v.source === 'ai');
  const hasNext = !!ai && ai !== last;
  if (next) next.textContent = hasNext ? ai!.name : '';
  if (arrow) arrow.hidden = !hasNext;
}

/* —— 侧栏项目卡状态 + 全局「未接后端」提示条：按真实连接结果填充（已连接 feature / 离线快照） —— */
function renderProjectStatus() {
  const el = $('#side-project-status');
  const live = (window as any).__dslwLive as { connected?: boolean; feature?: string } | undefined;
  if (el) {
    el.textContent = live?.connected
      ? `已连接 design-canvas${live.feature ? ` · ${live.feature}` : ''}`
      : '离线 · 未连接后端';
  }
  // 全局离线提示条：仅后端不可达时显示（有连接即隐藏），常驻提示当前是离线观测而非实时
  const banner = $('#offline-banner');
  if (banner) banner.hidden = !!live?.connected;
}

/* ================= 项目管理：切换项目 + 导入新项目（追踪其 DSL） ================= */

/** 切换到后端某个 feature：重建「易读/专业」双数据源 → 归一化加载 → 挂 live 定位，供全站追踪该项目的 DSL */
async function switchToFeature(feature: string, opts?: { silent?: boolean }): Promise<void> {
  const [nav, live] = await Promise.all([resolveNavSource(feature), resolveLiveSourceFor(feature)]);
  const src = nav ?? live?.source;
  if (!src) throw new Error(`无法加载项目「${feature}」的数据源（后端未就绪？）`);
  navSourceEntry = nav;
  liveSourceEntry = live?.source ?? null;
  currentProjectDir = live?.projectDir ?? null;
  currentFeature = feature;
  (window as any).__dslwLive = { connected: true, source: src.id, feature, projectDir: currentProjectDir };
  loadProject(src.project, !!opts?.silent, src.rawDsl, true);
  refreshModeToggle();
  // 模式按钮高亮对齐实际加载的源：有 nav → 易读；缺 nav（新项目未生成 overview/teach）→ 专业
  $('#mode-toggle')?.querySelectorAll<HTMLButtonElement>('.dslw-seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === 'readable' ? !!nav : !!live?.source);
  });
  renderProjectStatus();
  void loadNotes(feature);
  pushLog('data', `已切换到项目「${feature}」 · 追踪其 DSL（易读/专业两源已重建）`);
  if (!opts?.silent) updateSideBadges();
}

/** 拉后端 feature 列表，填充侧栏「切换项目」下拉（当前 feature 置为选中项） */
async function refreshProjectList(selectFeature?: string) {
  let metas: FeatureMeta[] = [];
  try { metas = await listFeatures(); } catch { /* 后端不可达：下拉保持空态 */ }
  const sel = $('#project-switch') as HTMLSelectElement | null;
  if (!sel) return;
  const cur = selectFeature || sel.value || currentFeature || '';
  const prev = sel.value;
  sel.innerHTML = '<option value="">— 选择项目 —</option>'
    + metas
        .filter((m) => m.feature)
        .map((m) => `<option value="${esc(m.feature)}" ${m.feature === cur ? 'selected' : ''}>${esc(m.title || m.feature)}（${m.files} 文件）</option>`)
        .join('');
  if (!cur && prev && metas.some((m) => m.feature === prev)) sel.value = prev; // 无当前项时保留用户上次选择
}

/** 从 <input webkitdirectory> 所选目录读取文本源码 → 上传 /api/import → 导入后自动切到新项目 */
async function importNewProject(): Promise<void> {
  const input = $('#import-dir-input') as HTMLInputElement;
  const progress = $('#import-progress');
  const btn = $('#import-project-btn') as HTMLButtonElement;
  const files = Array.from(input.files || []);
  input.value = ''; // 清空以便再次选择同一目录
  if (!files.length) return;

  // 只传文本源码：过滤依赖/构建产物/二进制/超大文件，避免把日志与二进制当文本拖垮导入
  const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|\.design-canvas|__pycache__|\.next|\.venv|venv|target)(\/|$)/;
  const BIN_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|svg|woff2?|ttf|eot|pdf|zip|tar|gz|7z|rar|exe|dll|so|dylib|a|o|class|jar|pyc|pyd|wasm|map|lock|db|sqlite|node|ico|mp4|mov|avi|mp3|wav|flac|webm)$/i;
  const BIN_BYTES = /[\x00-\x08\x0B\x0C\x0E-\x1F]/; // 空字节等不可打印控制字符 → 视为二进制
  const MAX_TEXT = 4 * 1024 * 1024; // 单文件 > 4MB 跳过

  const uploads: { path: string; content: string }[] = [];
  let skipped = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = f.webkitRelativePath || f.name;
    if (!rel || SKIP_DIR.test(rel) || BIN_EXT.test(rel)) { skipped++; continue; }
    if (f.size > MAX_TEXT) { skipped++; continue; }
    let content: string;
    try { content = await f.text(); } catch { skipped++; continue; }
    if (content.length > 8 * 1024 * 1024 || BIN_BYTES.test(content.slice(0, 8192))) { skipped++; continue; }
    uploads.push({ path: rel.replace(/\\/g, '/'), content });
    if (progress) progress.textContent = `读取源码 ${i + 1}/${files.length} · 待上传 ${uploads.length} 个${skipped ? ` · 已跳过 ${skipped}` : ''}`;
  }
  if (!uploads.length) { toast('没有可导入的文本源码文件', 'circle-x'); return; }

  try {
    if (btn) btn.disabled = true;
    if (progress) { progress.hidden = false; progress.classList.remove('done'); progress.textContent = `正在导入 ${uploads.length} 个文件 → 后端扫描解析 DSL…`; }
    const r = await importProjectFromFiles(uploads);
    toast(`项目导入完成：${r.feature}`, 'package-plus');
    if (progress) progress.textContent = `导入完成 · ${r.feature} · 正在追踪它的 DSL…`;
    await refreshProjectList(r.feature);
    await switchToFeature(r.feature);
    if (progress) { progress.textContent = '已开始追踪新项目 DSL'; progress.classList.add('done'); }
  } catch (e) {
    toast(`导入失败：${(e as Error).message}`, 'circle-x');
    if (progress) progress.textContent = `导入失败：${(e as Error).message}`;
  } finally {
    if (btn) btn.disabled = false;
    setTimeout(() => { if (progress) { progress.hidden = true; progress.textContent = ''; progress.classList.remove('done'); } }, 4000);
  }
}

/** 本地绝对路径导入（大项目免上传）：填路径 → POST /api/import source_dir → 自动切到新项目 */
async function importLocalPath(): Promise<void> {
  const input = $('#import-path-input') as HTMLInputElement | null;
  const progress = $('#import-progress');
  const btn = $('#import-path-btn') as HTMLButtonElement;
  const src = (input?.value || '').trim();
  if (!src) { toast('请先填写本地绝对路径', 'circle-x'); input?.focus(); return; }
  try {
    if (btn) btn.disabled = true;
    if (progress) { progress.hidden = false; progress.classList.remove('done'); progress.textContent = `正在导入本地路径：${src} → 后端扫描解析 DSL…`; }
    const r = await importProjectFromPath(src);
    toast(`项目导入完成：${r.feature}`, 'package-plus');
    if (progress) progress.textContent = `导入完成 · ${r.feature} · 正在追踪它的 DSL…`;
    await refreshProjectList(r.feature);
    await switchToFeature(r.feature);
    if (progress) { progress.textContent = '已开始追踪新项目 DSL'; progress.classList.add('done'); }
  } catch (e) {
    toast(`导入失败：${(e as Error).message}`, 'circle-x');
    if (progress) progress.textContent = `导入失败：${(e as Error).message}`;
  } finally {
    if (btn) btn.disabled = false;
    setTimeout(() => { if (progress) { progress.hidden = true; progress.textContent = ''; progress.classList.remove('done'); } }, 4000);
  }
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
// 运行一次"观测"。live 模式优先走 design-canvas trace-exec 真回放（真实执行宿主函数链）；
// 后端不可达 / 宿主无 detail 链时透传后端真实原因，并降级为本地观测（只汇报真实数据，绝不伪造）。
async function runProbe(probeId: string) {
  const probe = state.probes.find((p) => p.id === probeId);
  if (!probe) return;
  if (currentFeature) {
    try {
      await runProbeReal(probe);
      return;
    } catch (e) {
      const why = (e as Error).message || String(e);
      toast(`真实回放未走通：${why}（已降级本地观测）`, 'info');
      pushLog('probe-run', `真实回放未走通：${why}；已降级为本地观测（只汇报 DSL 自带真实数据，不模拟）`);
      lastTrace = null;
      if (state.selectedId === probe.nodeId) renderPanel();
    }
  }
  runProbeMock(probe.id);
}

/** compact 值 → 面板可读文本 */
function valueLabel(v: unknown): string {
  if (v === undefined) return '';
  if (v === null) return 'null';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 40 ? s.slice(0, 37) + '…' : s;
}

/** 探针入参框占位/提示：按宿主链第一步真实参数名动态提示，支持多参；无数可填时明示"无参" */
function probeInputHint(p?: Probe): { placeholder: string; note: string } {
  const ps = p?.entryParams || [];
  if (!ps.length) return { placeholder: 'JSON 入参（可选）→ 运行观测', note: '' };
  let json = '';
  if (ps.length === 1) json = `可直接填值，或 {"${ps[0]}":…}`;
  else json = `如 {${ps.map((n) => `"${n}":…`).join(',')}}`;
  return { placeholder: `该函数入参【${ps.join('、')}】${json}`, note: `需 ${ps.length} 个参数：${ps.join('、')}` };
}
/** 探针入参框 HTML：placeholder 按真实参数名动态提示（多参/无参）；来源标注跟随真实状态（已连后端=真回放，离线=本地观测） */
function runProbeHtml(p: Probe): string {
  const hint = probeInputHint(p);
  const via = currentFeature ? 'design-canvas 真回放' : '离线本地观测';
  return `<div class="dslw-probe-run-row"><input id="probe-run-input" class="dslw-probe-input" placeholder='${esc(hint.placeholder)}' spellcheck="false"/><span class="dslw-flowcard-via">${via}</span></div>`
    + (hint.note ? `<div class="dslw-probe-param-hint">${esc(hint.note)}</div>` : '')
    + `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">入：${p.observed?.input.join('、') || '—'}</span></div>`
    + `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">出：${p.observed?.output.join('、') || '—'}</span></div>`;
}

/** 把 trace-exec 一步 → 运行时契约事件（error 标 unexpected=疑似 bug；unsupported=未支持但不报 bug） */
function stepEvent(s: TraceStep): ContractEvent {
  return s.status === 'error'
    ? { outcome: 'error', label: s.func_name, errorCode: 'RUNTIME', severity: 'unexpected' }
    : { outcome: 'ok', label: s.func_name };
}
/** 全视图节点 label 表（跨所有子视图） */
function labelMap(): Map<string, string> {
  const m = new Map<string, string>();
  const walk = (v: IRView) => v.nodes.forEach((n) => { m.set(n.id, n.label); if (n.children) walk(n.children); });
  state.stack.forEach(walk);
  return m;
}

/** 真回放：调 /api/trace-exec，拿宿主 detail 链的真实执行轨迹，逐步骤回写契约 + 渲染到面板 */
async function runProbeReal(probe: Probe) {
  const inputEl = $('#probe-run-input') as HTMLInputElement | null;
  const inputRaw = inputEl?.value?.trim() || '';
  let inputValue: unknown;
  if (inputRaw) { try { inputValue = JSON.parse(inputRaw); } catch { inputValue = inputRaw; } }
  // 已知该函数需入参却空着没填：给按名引导，不静默跑出吓人的运行时错误
  const knownParams = probe.entryParams || [];
  if (!inputRaw && knownParams.length > 0) {
    toast(`该函数需要 ${knownParams.length} 个入参：${knownParams.join('、')}，请在入参框填 JSON（无参函数可直接运行）`, 'info');
    return;
  }

  const { steps, entryParams } = await traceExec(currentFeature!, probe.nodeId, inputValue);
  if (!steps.length) throw new Error('trace-exec 返回空轨迹');
  if (entryParams.length) probe.entryParams = entryParams; // 回填真实参数名，面板据此渲染多参/无参提示
  lastTrace = { nodeId: probe.nodeId, steps };

  probe.runs += 1;
  const primary = steps.find((s) => s.node_id === probe.nodeId) || steps[0];
  const inL = valueLabel(primary?.in_value), outL = valueLabel(primary?.out_value);
  probe.observed = { input: inL ? [inL] : [], output: outL ? [outL] : [] };
  probe.lastEvent = stepEvent(primary!);

  // 逐步骤回写运行时契约（单向投影，只报告不造假；error 步骤标 unexpected）
  const labels = labelMap();
  for (const s of steps) {
    const ev = stepEvent(s);
    const i = valueLabel(s.in_value), o = valueLabel(s.out_value);
    applyProbeObservation(state.contract, {
      nodeId: s.node_id, nodeLabel: labels.get(s.node_id) || s.func_name, addedBy: 'llm',
    } as Probe, i ? [i] : [], o ? [o] : [], ev);
  }
  const okN = steps.filter((s) => s.status === 'ok').length;
  const errN = steps.filter((s) => s.status === 'error').length;
  const unsN = steps.length - okN - errN;
  pushLog('probe-run', `探针真回放 · ${probe.nodeLabel}：${steps.length} 步真实执行（✓${okN} ${errN ? `✗${errN} ` : ''}${unsN ? `△${unsN}` : ''}）`);
  renderNodes();
  if (state.selectedId === probe.nodeId) renderPanel();
  renderSubviewInto();
  updateSideBadges();
  playProbeFx(probe.nodeId, probe.observed?.input || [], probe.observed?.output || []);
  toast(`真实回放 #${probe.runs} · ${probe.nodeLabel}：✓${okN}/${errN ? `✗${errN} ` : ''}${unsN}unsupported（design-canvas trace-exec）`, 'activity');
}

/** 渲染某节点上次真回放的执行轨迹（每步 func 名 + 状态/入出值/异常原因，来源标 design-canvas）；
 *  该节点无真实轨迹（未运行/失败降级模拟）时返回空串，绝不把模拟假扮成真实。 */
function renderProbeTrace(nodeId: string): string {
  if (!lastTrace || lastTrace.nodeId !== nodeId) return '';
  const items = lastTrace.steps.map((s) => {
    const icon = s.status === 'ok' ? '✓' : s.status === 'error' ? '✗' : '△';
    const color = s.status === 'ok' ? '#16a34a' : s.status === 'error' ? '#dc2626' : '#b45309';
    return `<div class="dslw-probe-trace-step">
      <div class="dslw-probe-trace-arrow"><b style="color:${color}">${icon}</b> ${esc(s.func_name)}</div>
      ${s.in_value !== undefined && s.in_value !== null && s.in_value !== '' ? `<div class="dslw-probe-trace-val">入 ${esc(valueLabel(s.in_value))}</div>` : ''}
      ${s.out_value !== undefined && s.out_value !== null && s.out_value !== '' ? `<div class="dslw-probe-trace-val">出 ${esc(valueLabel(s.out_value))}</div>` : ''}
      ${s.note ? `<div class="dslw-probe-trace-note">${esc(s.note)}</div>` : ''}
    </div>`;
  }).join('');
  return `<div class="dslw-probe-trace">
    <div class="dslw-probe-trace-head"><i data-lucide="refresh-cw"></i>真实执行轨迹 · design-canvas 回放</div>
    ${items}
  </div>`;
}

// 离线/后端无法真回放时的降级观测：只汇报该卡 DSL 自带的真实运行数据
// （runtime 数据名 receives/emits + 可重放轨迹 trace），绝不伪造流量。
// 节点无任何真实运行数据时，明确告知「无法观测」，不模拟。
function runProbeMock(probeId: string) {
  const probe = state.probes.find((p) => p.id === probeId);
  if (!probe) return;
  const n = findNodeById(probe.nodeId);
  const rt = n?.runtime;
  const input = rt?.receives || [];
  const output = rt?.emits || [];
  const hasTrace = !!(rt?.trace?.length);
  probe.runs += 1;
  probe.observed = { input, output };
  // 真实可重放轨迹：按已观测次数循环推进（一圈结束回到开头继续），汇报本次事件
  if (hasTrace) probe.lastEvent = rt!.trace![(probe.runs - 1) % rt!.trace!.length];
  const ev = probe.lastEvent;
  const evNote = ev
    ? (ev.outcome === 'ok' ? `✓ ${ev.label}` : ev.outcome === 'panic' ? `✗ panic · ${ev.label}` : `△ ${ev.errorCode} · ${ev.label}`)
    : '';
  const empty = !input.length && !output.length && !hasTrace;
  pushLog(isResidual(probe) ? 'probe-residual' : 'probe-run',
    `${probe.nodeLabel}：第 ${probe.runs} 次观测` + (empty
      ? ' · 该卡无真实运行数据（未连接 design-canvas 或该节点无 runtime），无法观测'
      : ` · 入 ${input.join('、') || '—'} 出 ${output.join('、') || '—'}` + (evNote ? ` · ${evNote}` : '')) + (isResidual(probe) ? '（已超阈，疑似忘拔）' : ''));
  renderNodes();
  if (state.selectedId === probe.nodeId) renderPanel();
  // 有真实观测才回写运行时契约；空观测不沉淀假数据
  if (!empty) {
    const ce = applyProbeObservation(state.contract, probe, input, output, probe.lastEvent);
    if (ce) pushLog('contract', `运行时契约回写：${ce.label} · 入 ${ce.input.join('、') || '—'} 出 ${ce.output.join('、') || '—'}${ce.evidence} 次证据${ce.events.some((e) => e.severity === 'unexpected') ? ' · 轨迹含疑似bug' : ''}`);
  }
  renderSubviewInto();
  updateSideBadges();
  if (!empty) playProbeFx(probe.nodeId, input, output); // 探针可视化投影：令牌沿数据流边流动 + 数据名标签
  toast(empty
    ? `探针 #${probe.runs} · ${probe.nodeLabel}：该卡无真实运行数据，无法观测（未连接后端）`
    : `探针观测 #${probe.runs} · ${probe.nodeLabel}：入 ${input.join('、') || '—'} / 出 ${output.join('、') || '—'}` + (evNote ? ` | ${evNote}` : ''), 'activity');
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
/** 选中节点的上下游一度邻居（免画线高亮：入=蓝 出=红；仅数据流边，树结构 contains 不计） */
function flowHlSets(): { in: Set<string>; out: Set<string> } {
  const sIn = new Set<string>(), sOut = new Set<string>();
  const sel = state.selectedId;
  if (!sel) return { in: sIn, out: sOut };
  for (const e of currentView().edges) {
    if (e.kind === 'contains') continue; // 树结构不算数据流
    if (e.to === sel) sIn.add(e.from);
    if (e.from === sel) sOut.add(e.to);
  }
  return { in: sIn, out: sOut };
}
function nodeHtml(n: IRNode, hl?: { in: Set<string>; out: Set<string> }): string {
  const sel = n.id === state.selectedId ? 'selected' : '';
  // 阶段 B · P2 引用图谱：数据名模式标注「定义(产出者)/引用(消费方)」节点高亮
  const refD = refData();
  const refCls = refD
    ? (refD.producer.id === n.id ? ' dslw-node-ref def'
      : refD.consumers.some((c) => c.id === n.id) ? ' dslw-node-ref use' : '')
    : '';
  const refBadge = refD
    ? (refD.producer.id === n.id
      ? `<span class="dslw-node-refbadge def" title="数据名「${esc(refD.name)}」的定义位置（产出者）"><i data-lucide="pin"></i>定义</span>`
      : refD.consumers.some((c) => c.id === n.id)
        ? `<span class="dslw-node-refbadge use" title="引用数据名「${esc(refD.name)}」"><i data-lucide="git-fork"></i>引用</span>`
        : '')
    : '';
  // ①.7 免画线高亮（画线方案改版）：选中节点 → 上游一度染蓝、下游一度染红；有连线才虚化无关节点
  const hlIn = hl?.in.has(n.id) ?? false;
  const hlOut = hl?.out.has(n.id) ?? false;
  const hasHl = (hl?.in.size ?? 0) + (hl?.out.size ?? 0) > 0;
  const hlCls = n.id !== state.selectedId
    ? (hlIn ? ' dslw-node-hl-in' : hlOut ? ' dslw-node-hl-out' : hasHl ? ' dslw-node-hl-dim' : '')
    : '';
  // 阶段 B · P0：DSL 校验命中的节点当场标红（schema 错误 / 悬空引用 / 锚定断裂）
  const valErrs = state.validation?.nodeErrs.get(n.id) || [];
  const valBadge = valErrs.length
    ? `<span class="dslw-node-valbadge" title="${esc(valErrs.map((e) => e.msg).join('\n'))}"><i data-lucide="alert-triangle"></i>${valErrs.length}</span>`
    : '';
  const drill = n.children
    ? `<button class="dslw-node-drill" data-drill="${n.id}" title="展开子图">${n.children.nodes.length} 项<i data-lucide="chevron-right"></i></button>`
    : `<span class="dslw-node-footer-plain">${n.statusText}</span>`;
  // 源码文件卡：右侧「跳转到文件」按钮 → 系统文件管理器精确定位。
  // 用独立 data-node-reveal（不走全局 data-reveal click 委托），由 pointerdown 独占处理，避免同一次点击触发两次定位。
  const revealBtn = n.file
    ? `<button class="dslw-node-reveal" data-node-reveal="${esc(n.file)}" title="点击在文件管理器中定位：${esc(n.file)}"><i data-lucide="folder-open"></i>跳转到文件</button>`
    : '';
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
  // ①.5 出边/入边针脚：L3 实现路径步骤卡「吃什么/吐什么」（契约投影数据形态，非编造）
  const pinsTag = (n.pins && (n.pins.in?.length || n.pins.out?.length))
    ? `<div class="dslw-node-pins">${n.pins.in?.length ? `<span class="dslw-node-pin in" title="入边：这步吃什么"><i data-lucide="log-in"></i>${esc(n.pins.in.join('、'))}</span>` : ''}${n.pins.out?.length ? `<span class="dslw-node-pin out" title="出边：这步吐什么"><i data-lucide="log-out"></i>${esc(n.pins.out.join('、'))}</span>` : ''}</div>`
    : '';
  // ①.6 管线缺口（二期）：这步入/出在本功能内无法闭环 → 疑漏一步（卡右上角警示角标）
  const gapsTag = (n.gaps?.length ?? 0) > 0
    ? `<span class="dslw-node-gapbadge" title="${esc(n.gaps!.map((g) => g.msg).join('\n'))}"><i data-lucide="unlink"></i>疑漏步</span>`
    : '';
  // ② 局部埋点：有探针的卡显示被动徽标；选中卡显示可操作的 埋/拔 动作（卡片选点埋点）
  //    节点有 DSL 校验错误时隐藏探针徽标 —— 两个角标同角落，校验错误更紧急
  const probe = probeOf(n.id);
  const probeBadge = probe && !valErrs.length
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
  // 角色标签中文化（四层下钻导航角色：intro/feature/step/file 不再裸显英文）
  const ROLE_ZH: Record<string, string> = { intro: '软件介绍', feature: '功能', step: '步骤', file: '文件' };
  return `<div class="dslw-node ${sel}${hlCls}${refCls}${valErrs.length ? ' dslw-node-invalid' : ''}" data-id="${n.id}"${style}>
    ${accentBar}
    <span class="dslw-node-port in"></span>
    <span class="dslw-node-port out"></span>
    ${refBadge}
    ${valBadge}
    ${gapsTag}
    ${bugBadge}
    ${probeBadge}
    <div class="dslw-node-status"><span class="dslw-status-dot ${statusKindOf[n.status]}"></span><span class="dslw-status-text ${statusKindOf[n.status]}${n.status === 'focus' ? ' focus-text' : ''}">${n.statusText}</span></div>
    <div class="dslw-node-title-row"><div class="dslw-node-icon"><i data-lucide="${iconFor(n)}"></i></div><div class="dslw-node-name">${esc(n.label)}</div></div>
    <div class="dslw-node-desc"><span class="dslw-node-role">${esc(ROLE_ZH[n.role] || n.role)}</span>${esc(n.panel?.subtitle || n.statusText)}</div>
    ${flowChips}
    ${shapeTag}
    ${pinsTag}
    ${rtChip}
    <div class="dslw-node-footer">${drill}${revealBtn}${probeAction}</div>
  </div>`;
}
function renderNodes() {
  const hl = flowHlSets();
  nodesLayer.innerHTML = currentView().nodes.map((n) => nodeHtml(n, hl)).join('');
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

// 规整矩阵平铺：行优先排布，每行固定列数(2..8)、行高取该行最高卡，同行对齐成规整行列（九宫格式）。
// · 自动选列数让整体纵横比贴合视口 → 内容铺满不浪费空白，且卡片尽量保持原生大小不被 fit 压扁
// · 行列规整：同列纵向对齐、同行横向对齐，一眼可扫，不再"按最短列瀑布流"堆成一条长条
function gridLayout(view: IRView) {
  const nodes = view.nodes;
  if (nodes.length < 2) return;
  const cardW = (n: IRNode) => Math.min(n.w || 240, 240);
  const cardH = (n: IRNode) => state.heights.get(n.id) ?? n.h ?? 80;
  const vw = viewport.clientWidth || 1440, vh = (viewport.clientHeight || 900) - 8;
  const GX = 24, GY = 20, PAD = 80;
  const n = nodes.length;
  const CW = Math.max(...nodes.map(cardW));            // 统一列宽 → 同列对齐规整
  let best: { cols: number; zoom: number; score: number } | null = null;
  for (let cols = 2; cols <= 8; cols++) {
    const rows = Math.ceil(n / cols);
    const rowH = new Array<number>(rows).fill(0);
    nodes.forEach((nd, i) => { const r = Math.floor(i / cols); rowH[r] = Math.max(rowH[r], cardH(nd)); });
    const W = cols * CW + (cols - 1) * GX + PAD * 2;
    const H = rowH.reduce((s, x) => s + x, 0) + (rows - 1) * GY + PAD * 2;
    const zoom = Math.min(vw / W, vh / H);
    const aspectErr = Math.abs(W / H - vw / vh);       // 贴视口比例 → 少留白
    const score = aspectErr * 50 + Math.abs(1 - Math.min(zoom, 1)) * 100; // 卡片尽量原生大小不清
    if (!best || score < best.score) best = { cols, zoom, score };
  }
  const cols = best!.cols;
  const rows = Math.ceil(n / cols);
  const rowH = new Array<number>(rows).fill(0);
  nodes.forEach((nd, i) => { const r = Math.floor(i / cols); rowH[r] = Math.max(rowH[r], cardH(nd)); });
  // 预置每行起点 y（末行不满也要推进，否则末行所有卡叠在同一个 y）
  const rowY = new Array<number>(rows).fill(0);
  let acc = PAD;
  for (let r = 0; r < rows; r++) { rowY[r] = acc; if (r < rows - 1) acc += rowH[r] + GY; }
  nodes.forEach((nd, i) => {
    const r = Math.floor(i / cols), c = i % cols;
    nd.x = PAD + c * (CW + GX);
    nd.y = rowY[r];
    state.pos.set(nd.id, { x: nd.x, y: nd.y });
  });
  view.width = cols * CW + (cols - 1) * GX + PAD * 2;
  view.height = rowH.reduce((s, x) => s + x, 0) + (rows - 1) * GY + PAD * 2;
}
function ensureLayout(view: IRView) {
  if (layoutDone.has(view.id)) return;
  gridLayout(view);
  layoutDone.add(view.id);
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
function clampZoom(z: number) { return Math.min(1.6, Math.max(0.35, z)); }
// 把世界边界收缩到"真实内容包围盒 + 留白"，并做原点归一化（整体平移到非负区域）。
// · 高度取 state.heights 实测值（renderNodes 之后才有），不再回退到 JSON 过大的 n.h
// · 若最左/最上落在负区，整组平移，避免内容被推到屏幕外
function tightenWorldBounds() {
  const view = currentView();
  const ns = view.nodes;
  if (!ns.length) { view.width = 320; view.height = 200; return; }
  const PAD = 80;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of ns) {
    // 用"实际渲染尺寸"收紧：声明宽高（尤其宽容器卡）常比真实卡片大几千 px，
    // 若按声明值算，世界会被横向拉出大片空档、fit 缩到最小倍数、内容被挤偏。
    const el = nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${n.id}"]`);
    const w = el ? el.offsetWidth : (n.w || 240);
    const h = el ? el.offsetHeight : (state.heights.get(n.id) ?? n.h ?? 48);
    maxX = Math.max(maxX, n.x + w);
    maxY = Math.max(maxY, n.y + h);
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
  }
  // 原点归一化：最左/最上至少留 PAD 边距
  const ox = (minX < PAD) ? PAD - minX : 0;
  const oy = (minY < PAD) ? PAD - minY : 0;
  if (ox || oy) for (const n of ns) {
    n.x += ox; n.y += oy;
    const el = nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${n.id}"]`);
    if (el) { el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
  }
  maxX += ox; maxY += oy;
  view.width = Math.max(maxX + PAD, 320);
  view.height = Math.max(maxY + PAD, 200);
}
function applyTransform() {
  world.style.transform = `translate(${state.panX}px,${state.panY}px) scale(${state.zoom})`;
  world.style.width = `${viewW()}px`;
  world.style.height = `${viewH()}px`;
  $('#zoom-val')!.textContent = `${Math.round(state.zoom * 100)}%`;
  renderMinimap();
}
function fitToView() {
  const vw = viewport.clientWidth, vh = viewport.clientHeight;
  state.zoom = clampZoom(Math.min(vw / viewW(), vh / viewH(), 1.25));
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
  ensureLayout(view);
  // 导航层级变化 → 图模式改出该层图，作废旧 manifest（防 overlay 开着时切到旧层）
  archifyManifest = null;
  // 把节点坐标(map by id)重置为当前视图新坐标（不同来源 id 可能不同）
  state.pos = new Map(view.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  // 避免 crumbs 重复（被 drill 调用时 id 唯一；被 breadcrumb 复用）
  if (!state.crumbs.some((c) => c.id === id)) state.crumbs.push({ id, label });
  state.selectedId = '';
  state.stack.push(view);
  renderAll();
  fitToView();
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
  fitToView();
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
  toast(`已定位到变化的卡：${nodeLabel || findNodeById(nodeId)?.label || nodeId}`, 'locate-fixed');
}
function loadProject(p: IRProject, fromCrumbsReset = false, rawDsl?: unknown, base = false) {
  if (rawDsl !== undefined) state.rawDsl = rawDsl;
  // base=true：来自数据源/后端的原始 DSL，作为「预览沙盘重置」的基线（应用/重置不改它）
  if (base && rawDsl !== undefined) { state.dslBase = rawDsl; state.dslBaseProject = p; }
  state.dslDirty = false; // 加载即对齐基线，编辑器回到已应用态
  state.project = p;
  // 语义来源覆盖是当前视图的临时编辑，切换数据源即作废
  state.sourceOverrides = new Map();
  state.stack = [p.root];
  state.crumbs = [];
  state.selectedId = '';
  layoutDone.clear();                       // 新数据源重新排版
  ensureLayout(p.root);
  state.pos = new Map(p.root.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
  seedAutoProbes(); // LLM 自动埋点：运行轨迹含 unexpected 的卡默认挂探针
  state.contract = buildContract(p.root); // 运行时契约台帐：重建静态基线（不写回原始 DSL）
  // 阶段 B · P0：对当前原始 DSL 当场校验，画布据此标红节点/边
  state.validation = state.rawDsl !== undefined ? validateDSL(state.rawDsl) : null;
  renderAll();
  fitToView();
  renderValidationBanner();
  $(`.dslw-project-name`)!.textContent = p.title;
  updateSideBadges();
  if (!fromCrumbsReset) {
    pushLog('data', `数据源切换至「${p.title}」 · ${countNodes(p.root)} 节点`);
    toast(`已切换到「${p.title}」 · ${p.datasource}`, 'database');
  }
}

/* ================= 右侧面板（IR） ================= */
function explainSummary(p: IRPanel): string {
  return p.explain?.what ? `${esc(p.explain.what)}${p.explain?.why ? ` · ${esc(p.explain.why)}` : ''}` : '';
}
/** 该节点关联边的设计意图（overlay ③）：边级意图挂在边上，此处按该节点聚合展示
 *  出边=本节点依赖谁（▸依赖），入边=谁依赖本节点（◂被依赖）——绑定层级=该节点的一跳关系
 *  依赖门禁：只在真依赖边（非 contains、非 light/展示边）上展示；顺序承接等展示边永不承载意图 */
function incidentIntentsHtml(nodeId: string): string {
  const view = currentView();
  const labelOf = new Map(view.nodes.map((n) => [n.id, n.label]));
  const inc = view.edges
    .filter((e) =>
      (e.from === nodeId || e.to === nodeId) &&
      e.kind !== 'contains' && !e.light &&
      !!e.intent && !!(e.intent.reason || e.intent.boundary))
    .map((e) => {
      const out = e.from === nodeId;
      const neighbor = labelOf.get(out ? e.to : e.from) ?? (out ? e.to : e.from);
      return { out, neighbor, reason: e.intent!.reason, boundary: e.intent!.boundary };
    });
  if (!inc.length) return '';
  const row = (x: { out: boolean; neighbor: string; reason?: string; boundary?: string }) =>
    `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">${x.out ? '▸依赖' : '◂被依赖'} <b>${esc(x.neighbor)}</b></span><span class="dslw-flowcard-via">${esc(x.reason ?? '')}${x.boundary ? ` · 边界:${esc(x.boundary)}` : ''}</span></div>`;
  return `<div class="dslw-flowcard">${inc.map(row).join('')}</div>`;
}

/** 向上并集投影：本节点自有决策 + 全部后代（递归 children.nodes）——可读层不复制，渲染时从稳定叶子并集上来 */
function collectDecisions(n: IRNode): IRNodeDecision[] {
  const own = n.decisions ?? [];
  const sub = (n.children?.nodes ?? []).flatMap(collectDecisions);
  return [...own, ...sub];
}

/** 待改进项（问题/改进面）向上并集：本节点 panel.issues + 全部后代——「软件顶部=整体，功能层=该功能」的下钻依据 */
function collectIssues(n: IRNode): Array<{ issue: IRIssue; fromOwn: boolean }> {
  const own = (n.panel?.issues ?? []).map((issue) => ({ issue, fromOwn: true }));
  const sub = (n.children?.nodes ?? []).flatMap(collectIssues);
  return [...own, ...sub];
}

/** 问题清单展示（含并集）：own 带操作按钮、后代只读并标「下层」 */
function unionIssueList(union: Array<{ issue: IRIssue; fromOwn: boolean }>): string {
  if (!union.length) return `<div class="dslw-empty">✓ 此节点与下层暂无待处理问题</div>`;
  return union
    .map(({ issue: iss, fromOwn }) => `
    <div class="dslw-issue ${iss.severe ? 'severe' : ''} ${iss.resolved ? 'resolved' : ''}" data-issue="${iss.id}">
      <div class="dslw-issue-head"><span class="dslw-badge ${iss.tagCls}">${esc(iss.tag)}</span><span class="dslw-issue-title">${esc(iss.title)}</span>${fromOwn ? '' : '<span class="dslw-badge dslw-badge-info" style="margin-left:6px;">下层</span>'}</div>
      <div class="dslw-issue-desc">${esc(iss.desc)}</div>
      ${fromOwn ? `<div class="dslw-issue-actions">
        <button class="dslw-issue-btn primary" data-action="accept">采纳建议</button>
        <button class="dslw-issue-btn" data-action="ignore">忽略</button>
        <button class="dslw-issue-btn" data-action="discuss">讨论</button>
      </div>` : ''}
    </div>`).join('');
}

/** 决策手风琴正文：own 在前、后代在后（后代标「下层」） */
function decisionBodyHtml(ownCount: number, union: IRNodeDecision[]): string {
  if (!union.length) return '<div class="dslw-empty">此节点与下层暂无设计决策</div>';
  const rows = union
    .map((d, i) => {
      const meta = [d.status, d.author, d.updated_at].filter(Boolean).join(' · ');
      const where = i < ownCount ? '' : `<span class="dslw-badge dslw-badge-info" style="margin-left:6px;">下层</span>`;
      const versions = d.versions?.length
        ? `<div class="dslw-note-tip-sub">曾迭代 ${d.versions.length} 版${d.versions[d.versions.length - 1]?.author ? ` · 最近由 ${esc(d.versions[d.versions.length - 1].author!)}` : ''}</div>`
        : '';
      return `<div class="dslw-param"><div class="dslw-param-head"><span class="dslw-param-label">${esc(d.summary)}${where}</span></div>${meta ? `<div class="dslw-param-desc">${esc(meta)}</div>` : ''}${d.rationale ? `<div class="dslw-param-desc">${esc(d.rationale)}</div>` : ''}${versions}</div>`;
    })
    .join('');
  return `<div class="dslw-goalsblock">${rows}</div>`;
}

/** 项目级结构化目标（overlay ④ → base meta.goals）——feature 级，不随节点绑定 */
function goalsHtml(goals?: IRGoal[]): string {
  if (!goals || goals.length === 0) return '';
  const rows = goals
    .map((g) =>
      `<div class="dslw-param"><div class="dslw-param-head"><span class="dslw-param-label">${esc(g.status ?? 'active')} · ${esc(g.title)}</span></div>${g.description ? `<div class="dslw-param-desc">${esc(g.description)}</div>` : ''}</div>`)
    .join('');
  return `<div class="dslw-goalsblock"><div class="dslw-panel-section-label"><i data-lucide="target"></i>项目目标（feature 级 · 不随节点绑定）</div>${rows}</div>`;
}

function renderPanel() {
  // 阶段 B · P2 引用图谱：数据名模式下右侧面板切换为「定义 + 引用位置」清单
  const refPanelD = refData();
  if (refPanelD) { renderRefPanel(refPanelD); return; }
  const n = currentView().nodes.find((x) => x.id === state.selectedId);
  if (!n) {
    // 无选中节点（如视图切换后旧选中失效）：收起右侧面板，不留空壳遮住右上角控件
    panel.classList.remove('is-open');
    panel.innerHTML = '';
    return;
  }
  const p: IRPanel = n.panel || emptyPanel(n);
  // 设计意图展示（overlay 缺口收尾）：项目目标(feature 级) + 该节点关联边的设计意图(边级)
  const goalsBlock = goalsHtml(state.project.goals);
  const intentsHtml = incidentIntentsHtml(n.id);
  // 决策向上并集：本节点自有 + 后代（稳定叶子锚定，可读层投影）
  const unionDecisions = collectDecisions(n);
  const ownDecCount = n.decisions?.length ?? 0;
  // 待改进项向上并集：本节点 panel.issues + 后代（软件顶层=整体，功能层=该功能）
  const unionIssues = collectIssues(n);
  const ownIssueCount = p.issues?.length ?? 0;
  const decisionAcc = unionDecisions.length
    ? `<div class="dslw-accordion-item is-open">
  <button class="dslw-accordion-heading" data-acc="__decision">
    <span class="dslw-accordion-title">${ownDecCount === unionDecisions.length ? `决策（${ownDecCount}）` : `决策（本节点 ${ownDecCount} · 含下层 ${unionDecisions.length}）`}</span>
    <i data-lucide="chevron-down" class="dslw-accordion-chevron"></i>
  </button>
  <div class="dslw-accordion-body">${decisionBodyHtml(ownDecCount, unionDecisions)}</div>
</div>`
    : '';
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
      + runProbeHtml(probe)
      + renderProbeTrace(n.id)
      : `<div class="dslw-flowcard-row"><span class="dslw-flowcard-node">只观测这一张卡的入/出数据名，不影响其它卡片</span></div>`}
  </div>`;
  const tabOrder: PanelTab[] = ['issues', 'params', 'code', 'approve', 'io'];
  const has = (t: PanelTab) =>
    t === 'approve' ? true
    : t === 'issues' ? unionIssues.length > 0 // 待改进项：含下层并集
    : t === 'params' ? (p.params?.length ?? 0) > 0
    : t === 'code' ? !!(p.code && p.code.length)
      : !!p.io;

  // 折叠式手风琴：默认第一个有内容的展开
  const sectionsHtml = tabOrder.filter(has).map((t, idx) => {
    const label = t === 'params' ? '参数配置' : t === 'issues' ? `待改进 (${ownIssueCount === unionIssues.length ? ownIssueCount : `${ownIssueCount} · 含下层 ${unionIssues.length}`})` : t === 'code' ? '关联代码' : t === 'approve' ? '代码审批' : '输入输出';
    const body = t === 'issues' ? unionIssueList(unionIssues) : paneHtml(t, p);
    const open = idx === 0; // 默认首项展开
    return `
<div class="dslw-accordion-item ${open ? 'is-open' : ''}">
  <button class="dslw-accordion-heading" data-acc="${t}">
    <span class="dslw-accordion-title">${label}</span>
    <i data-lucide="chevron-down" class="dslw-accordion-chevron"></i>
  </button>
  <div class="dslw-accordion-body">${body}</div>
</div>`;
  }).join('');

  // 数据流 + 局部探针 合并为一个可收回手风琴（默认折叠）：看数据流、埋探针、运行观测一处搞定
  const auxHtml = [{
    l: '数据流 · 探针',
    b: (flowBlock || `<div class="dslw-empty">该卡暂无数据流绑定</div>`) + probeBlock,
  }].map((a, i) => `
<div class="dslw-accordion-item">
  <button class="dslw-accordion-heading" data-acc="__aux${i}">
    <span class="dslw-accordion-title">${a.l}</span>
    <i data-lucide="chevron-down" class="dslw-accordion-chevron"></i>
  </button>
  <div class="dslw-accordion-body">${a.b}</div>
</div>`).join('');

  // 边级设计意图手风琴：仅当本节点有关联的带意图的边时展示（绑定层级=该节点一跳边）
  const intentAcc = intentsHtml
    ? `<div class="dslw-accordion-item is-open">
  <button class="dslw-accordion-heading" data-acc="__intent">
    <span class="dslw-accordion-title">设计意图 · 依赖关系（边）</span>
    <i data-lucide="chevron-down" class="dslw-accordion-chevron"></i>
  </button>
  <div class="dslw-accordion-body">${intentsHtml}</div>
</div>` : '';

  panel.innerHTML = `
    <div class="dslw-panel-header">
      <button class="dslw-panel-close" id="panel-close" title="关闭面板"><i data-lucide="x"></i></button>
      ${p.badge ? `<span class="dslw-badge ${p.badge.cls}">${esc(p.badge.text)}</span>` : ''}
      <div class="dslw-panel-title">${esc(p.title)}</div>
      <div class="dslw-panel-subtitle">${esc(p.subtitle)}</div>
      <div class="dslw-panel-header-sub">${explainSummary(p)}</div>
      <div class="dslw-panel-header-sub">${n.children ? `内含子图 <b>${n.children.nodes.length}</b> 个节点 · 双击节点或点沙盘展开按钮下钻` : ''}</div>
    </div>
    ${goalsBlock}
    <div class="dslw-panel-body accordion">${decisionAcc}${intentAcc}${auxHtml}${sectionsHtml}</div>
  `;
  icons();

  $('#panel-close')!.addEventListener('click', () => panel.classList.remove('is-open'));
  // 手风琴：点击标题展开/折叠
  panel.querySelectorAll<HTMLElement>('.dslw-accordion-heading').forEach((head) =>
    head.addEventListener('click', () => {
      const item = head.parentElement!;
      item.classList.toggle('is-open');
      icons(); // 重新渲染箭头 icon
    }));
  panel.querySelectorAll<HTMLElement>('.dslw-issue-btn').forEach((b) => b.addEventListener('click', onIssueAction));
  panel.querySelectorAll<HTMLInputElement>('input, select').forEach((i) =>
    i.addEventListener('input', () => toast('参数已更新（本地预览）', 'refresh-cw')));
  // 代码审批：刷新按钮 + 首个面板打开即拉取待审变更
  const apvRefresh = panel.querySelector<HTMLElement>('[data-apv-refresh]');
  if (apvRefresh) apvRefresh.addEventListener('click', () => refreshApprovals());
  const apvList = panel.querySelector<HTMLElement>('#code-approve-list');
  if (apvList) apvList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-apv-action]');
    if (btn) void onApproveAction(btn.dataset.apvAction as 'approve' | 'reject', btn.dataset.apvId as string);
  });
  if (currentProjectDir) refreshApprovals();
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
  if (t === 'approve') return approveHtml();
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
      <div class="dslw-code-path"><i data-lucide="file-code"></i><span class="dslw-reveal-link" data-reveal="${esc(c.path)}" title="点击在文件管理器中定位：${esc(c.path)}"><i data-lucide="folder-open"></i>${esc(c.path)}</span></div>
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
/* ================= 代码审批面板（关联代码同级） ================= */
function approveHtml(): string {
  if (!currentProjectDir)
    return `<div class="dslw-empty">未绑定代码目录。连接 design-canvas API 后，LLM 提交的代码变更会出现在这里供你审批。</div>`;
  return `
    <div class="dslw-approve-bar">
      <button class="dslw-apv-btn" data-apv-refresh><i data-lucide="refresh-cw"></i>刷新</button>
      <span class="dslw-approve-dir" title="${esc(currentProjectDir)}">${esc(shortDir(currentProjectDir))}</span>
    </div>
    <div id="code-approve-list" class="dslw-approve-list"><div class="dslw-empty">正在读取变更…</div></div>`;
}
function shortDir(dir: string): string {
  const parts = dir.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : dir;
}
function statusChip(c: CodeChange): string {
  if (c.status === 'executed') return `<span class="dslw-status-chip executed">已执行</span>`;
  if (c.status === 'rejected') return `<span class="dslw-status-chip rejected">已驳回</span>`;
  return `<span class="dslw-status-chip pending">待审批</span>`;
}
function diffHtml(c: CodeChange): string {
  const d = c.diffs?.[0];
  if (!d) return `<div class="dslw-diff pre"><div class="dslw-diff-pre">${esc(c.preview || '…')}</div></div>`;
  const pathLine = d.path ? `<div class="dslw-diff-head">${esc(d.path || d.op || 'diff')}</div>` : '';
  const before = Array.isArray(d.before) ? d.before.join('\n') : String(d.before ?? '');
  const after = Array.isArray(d.after) ? d.after.join('\n') : String(d.after ?? '');
  return `<div class="dslw-diff">${pathLine}<div class="dslw-diff-body">
    ${before.trim() !== '' ? `<div class="dslw-diff-label">- 之前</div><pre class="dslw-diff-pre rem">${esc(before)}</pre>` : ''}
    ${after.trim() !== '' ? `<div class="dslw-diff-label">+ 之后</div><pre class="dslw-diff-pre add">${esc(after)}</pre>` : ''}
  </div></div>`;
}
function approveCardHtml(c: CodeChange): string {
  const summ = (c.summary || []).map((s) => `<span class="dslw-chip">${esc(s)}</span>`).join('');
  const err = c.lastError ? `<div class="dslw-unresolved">阻断/异常：${esc(c.lastError)}</div>` : '';
  const actions = c.status === 'pending'
    ? `<div class="dslw-approve-actions">
        <button class="dslw-apv-btn primary" data-apv-action="approve" data-apv-id="${esc(c.id)}">通过</button>
        <button class="dslw-apv-btn danger" data-apv-action="reject" data-apv-id="${esc(c.id)}">驳回</button>
      </div>`
    : (c.result ? `<div class="dslw-unresolved">${esc(c.result)}</div>` : '');
  return `<div class="dslw-approve-card">
    <div class="dslw-approve-head">
      <span class="dslw-approve-label">${esc(c.label)}</span>${statusChip(c)}
    </div>
    ${summ ? `<div class="dslw-approve-summary">${summ}</div>` : ''}
    ${diffHtml(c)}
    ${err}
    ${actions}
  </div>`;
}
async function refreshApprovals() {
  const el = $('#code-approve-list');
  if (!el || !currentProjectDir) return;
  el.innerHTML = `<div class="dslw-empty"><span class="spinner"></span> 正在读取变更…</div>`;
  try {
    const changes = await listChanges(currentProjectDir);
    el.innerHTML = changes.length ? changes.map(approveCardHtml).join('') : `<div class="dslw-empty">没有待审批的代码变更</div>`;
    icons();
  } catch (e) {
    el.innerHTML = `<div class="dslw-empty">读取失败：${esc((e as Error).message)}</div>`;
  }
}
async function onApproveAction(action: 'approve' | 'reject', id: string) {
  if (!currentProjectDir) return;
  try {
    if (action === 'approve') {
      const r = await approveChange(currentProjectDir, id);
      if (r.success) { toast(`已执行：${r.result || '写盘完成'}`, 'check'); }
      else toast(`审批失败：${r.error || '未知'}`, 'alert');
    } else {
      const r = await rejectChange(currentProjectDir, id);
      if (r.success) { toast(`已驳回：${r.result || '丢弃完成'}`, 'x'); }
      else toast(`驳回失败：${r.error || '未知'}`, 'alert');
    }
    refreshApprovals();
  } catch (e) {
    toast('design-canvas API 异常：' + (e as Error).message, 'alert');
  }
}
function onIssueAction(e: Event) {
  const btn = e.currentTarget as HTMLElement;
  const issueEl = btn.closest<HTMLElement>('.dslw-issue')!;
  const action = btn.dataset.action;
  const msg = action === 'accept' ? '已采纳建议，变更进入待审清单' : action === 'ignore' ? '已忽略该问题' : '已发起讨论';
  issueEl.classList.add('resolved');
  pushLog('issue', `${msg}（${issueEl.querySelector('.dslw-issue-title')?.textContent || '问题'}）`);
  updateSideBadges();
  const accTitle = panel.querySelector<HTMLElement>('.dslw-accordion-heading[data-acc="issues"] .dslw-accordion-title');
  const remain = panel.querySelectorAll('.dslw-issue:not(.resolved)').length;
  if (accTitle) accTitle.textContent = `问题清单 (${remain})`;
  toast(msg, action === 'accept' ? 'check' : 'message-square');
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
  // 先渲染并测量真实卡片高度：收紧世界必须用"实际渲染尺寸"，否则会回退到 JSON 里
  // 过大的声明高度（n.h），导致世界比内容虚高几千 px、fit 缩到最小倍数后内容散落。
  renderNodes();
  relayoutByTemplate();                      // 用实测高宽重排当前模板（声明 n.h 常虚高几千 px）
  tightenWorldBounds();                        // 世界边界收缩到"真实内容包围盒 + 留白"
  world.style.width = `${viewW()}px`;
  world.style.height = `${viewH()}px`;
  renderConnections();
  renderMinimap();
  breadcrumb();
  if (state.selectedId) renderPanel();
  else panel.classList.contains('is-open') && renderPanel();
  refreshRegistry(false);
  // 阶段 C：布局重排/视图切换后，锚定节点的批注跟随节点新坐标
  reflowAnchored();
}

/* ================= 阶段 B · P0 浏览器实时校验横幅 =================
   DSL 校验结果的一行摘要（schema + 语义锚定）。错误节点/边已在画布当场标红。
   P1 预览沙盘：编辑器有未应用改动(dslDirty)时，横幅注明「预览」，提示未写画布。 */
function renderValidationBanner() {
  const banner = $('#val-banner');
  if (!banner) return;
  const v = state.validation;
  const preview = state.dslDirty ? '（预览 · 未应用）' : '';
  if (!v) { banner.hidden = true; banner.innerHTML = ''; return; }
  if (v.valid) {
    banner.hidden = false;
    banner.className = 'dslw-val-banner ok';
    banner.innerHTML = `<i data-lucide="shield-check"></i><span>DSL 校验通过 · schema + 语义锚定全部干净${preview}</span>`;
  } else {
    banner.hidden = false;
    banner.className = 'dslw-val-banner bad';
    banner.innerHTML = `<i data-lucide="alert-triangle"></i><span>DSL 校验发现 <b>${v.issues.length}</b> 处问题（schema / 悬空引用 / 锚定）${preview} —— 已标红画布 <b>${v.nodeErrs.size}</b> 节点 / <b>${v.edgeErrs.size}</b> 边</span>`;
  }
  icons();
}
// 网格排版依赖"真实渲染尺寸"。首遍 ensureLayout 时 state.heights 尚未测量，
// cardH 会回退到 DSL 声明的 n.h——那常常虚高几千 px，把行距/行高撑出大片空洞。
// 因此在 renderNodes 测量出真实高度后，用实测值重排一次，得到紧凑规整的最终坐标。
function relayoutByTemplate() {
  const view = currentView();
  gridLayout(view);
  for (const n of view.nodes) {
    state.pos.set(n.id, { x: n.x, y: n.y });
    const el = nodesLayer.querySelector<HTMLElement>(`.dslw-node[data-id="${n.id}"]`);
    if (el) { el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
  }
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
  // 阶段 B · P2 引用图谱：点「引用」按钮切换该数据名的高亮与引用位置面板（阻止冒泡到行定位）
  registryEl.querySelectorAll<HTMLElement>('[data-ref]').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); toggleRefGraph(b.dataset.ref!); }));
}
function issueHtml(iss: RegistryIssue): string {
  return `<div class="dslw-regissue"><span class="dslw-badge ${iss.tagCls}">${esc(iss.tag)}</span><div><div class="dslw-regissue-title">${esc(iss.title)}</div><div class="dslw-regissue-desc">${esc(iss.desc)}</div></div></div>`;
}
function nameHtml(d: DataName): string {
  const many = d.consumers.length > 1 ? '<span class="dslw-chip dslw-chip-brand">多处引用·类数据池</span>' : '';
  const cons = d.consumers.length
    ? d.consumers.map((c) => `<span class="dslw-regname-consumer" data-nid="${c.id}" title="定位：${esc(c.label)}">${esc(c.label)}</span>`).join('')
    : '<span class="dslw-muted">—</span>';
  const active = state.refName === d.key ? ' active' : '';
  return `<div class="dslw-regname${active}" data-nid="${d.producer.id}">
    <div class="dslw-regname-row">
      <b>${esc(d.name)}</b>${many}
      <button class="dslw-regname-ref${active ? ' on' : ''}" data-ref="${esc(d.key)}" title="引用图谱：高亮定义位置与全部引用（go-to-def / 引用）"><i data-lucide="git-fork"></i>${active ? '收起' : '引用'}</button>
      <span class="dslw-regname-producer" title="产出者">← ${esc(d.producer.label)}</span>
    </div>
    <div class="dslw-regname-cons"><span class="dslw-regname-cons-label">消费:</span>${cons}</div>
  </div>`;
}

/* ================= 阶段 B · P2 数据名引用图谱 =================
   LSP 级「go-to-def / 引用」：点注册表数据名的「引用」按钮 →
   ① 画布高亮定义节点(产出者·品牌色) + 引用节点(消费方·琥珀色) + 相关 flow 边
   ② 右侧面板切换为「定义位置 + 引用位置」清单，每项可点击定位 */
function refData(): DataName | null {
  if (!state.refName || !state.reg) return null;
  return state.reg.names.find((d) => d.key === state.refName) ?? null;
}
function toggleRefGraph(key: string) {
  if (state.refName === key) { clearRefGraph(); return; }
  const d = state.reg?.names.find((x) => x.key === key);
  if (!d) return;
  state.refName = key;
  renderNodes();
  renderConnections();
  renderPanel();
  refreshRegistry(false);
  toast(`引用图谱 · ${d.name}：1 定义 + ${d.consumers.length} 引用`, 'git-fork');
}
function clearRefGraph() {
  state.refName = null;
  renderNodes();
  renderConnections();
  renderPanel();
  refreshRegistry(false);
}
function refNodeRow(id: string, via: string): string {
  const n = nodeInView(id);
  if (!n) return '';
  return `<div class="dslw-ref-item" data-ref-go="${esc(id)}" title="定位：${esc(n.label)}">
    <i data-lucide="${iconFor(n)}"></i>
    <span class="dslw-ref-item-label">${esc(n.label)}</span>
    ${via ? `<span class="dslw-ref-item-via">${esc(via)}</span>` : ''}
    <span class="dslw-ref-item-go"><i data-lucide="corner-down-right"></i>定位</span>
  </div>`;
}
function renderRefPanel(d: DataName) {
  const defNode = nodeInView(d.producer.id);
  const defHtml = defNode
    ? refNodeRow(d.producer.id, '定义位置')
    : `<div class="dslw-empty">产出者不在当前视图（可能在子图），先下钻定位</div>`;
  const useHtml = d.consumers.length
    ? d.consumers.map((c) => refNodeRow(c.id, c.via)).join('')
    : `<div class="dslw-empty">该数据名暂无消费方（产出后无人引用）</div>`;
  panel.innerHTML = `
    <div class="dslw-panel-header">
      <button class="dslw-panel-close" id="panel-close" title="关闭面板"><i data-lucide="x"></i></button>
      <span class="dslw-badge dslw-badge-info">引用图谱</span>
      <div class="dslw-panel-title">数据名 · ${esc(d.name)}</div>
      <div class="dslw-panel-subtitle">产出者 → 消费方 · 靠数据名匹配（免连线）</div>
      <div class="dslw-panel-header-sub">${esc(d.producer.label)} 产出 · ${d.consumers.length} 处引用${d.consumers.length > 1 ? '（类数据池，多节点共享）' : ''}</div>
    </div>
    <div class="dslw-panel-body">
      <div class="dslw-ref-sec-t">定义位置 <span class="dslw-ref-count">1</span></div>
      <div class="dslw-ref-list">${defHtml}</div>
      <div class="dslw-ref-sec-t">引用位置 <span class="dslw-ref-count">${d.consumers.length}</span></div>
      <div class="dslw-ref-list">${useHtml}</div>
      <div class="dslw-ref-note"><i data-lucide="info"></i>点卡片定位节点；引用关系来自 DSL 的 flow 边（数据名匹配），改 DSL 即实时更新</div>
      <div class="dslw-ref-rename">
        <div class="dslw-ref-rename-t"><i data-lucide="edit-3"></i>重命名数据名 <span class="dslw-ref-rename-hint">全图谱同步 + 审批回写</span></div>
        <div class="dslw-ref-rename-row">
          <span class="dslw-ref-rename-old" title="旧数据名">${esc(d.name)}</span>
          <i data-lucide="arrow-right"></i>
          <input id="ref-rename-input" class="dslw-ref-rename-input" placeholder="新数据名" value="${esc(d.name)}" spellcheck="false">
        </div>
        <button class="dslw-apv-btn primary" id="ref-rename-submit"><i data-lucide="git-commit"></i>提交重命名审批</button>
        <div id="ref-rename-result"></div>
      </div>
    </div>
    <div class="dslw-ref-foot">
      <button class="dslw-ref-exit" id="ref-exit"><i data-lucide="x"></i>退出引用图谱</button>
    </div>`;
  icons();
  $('#panel-close')!.addEventListener('click', () => { clearRefGraph(); panel.classList.remove('is-open'); });
  panel.querySelectorAll<HTMLElement>('[data-ref-go]').forEach((el) =>
    el.addEventListener('click', () => {
      const id = el.dataset.refGo!;
      clearRefGraph(); // 退出图谱：回到节点面板看定义/引用详情
      selectNode(id, { suppressToast: true });
      focusOn(id);
    }));
  $('#ref-exit')!.addEventListener('click', clearRefGraph);
  $('#ref-rename-submit')!.addEventListener('click', () => onRefRenameSubmit(d));
  panel.classList.add('is-open');
}

/* ================= 阶段 B · P3 数据名重命名（全图谱同步 + 审批流回写） =================
   引用图谱面板内嵌重命名入口：填新名 → propose（干跑算影响面）→ 预览 diff →
   通过审批（approve 真改 DSL + 广播）或 驳回。 */
async function onRefRenameSubmit(d: DataName) {
  const input = $('#ref-rename-input') as HTMLInputElement | null;
  const result = $('#ref-rename-result');
  if (!input || !result) return;
  const newName = input.value.trim();
  if (!newName) { result.innerHTML = `<div class="dslw-unresolved">请输入新数据名</div>`; return; }
  if (newName === d.name) { result.innerHTML = `<div class="dslw-unresolved">新名与旧名相同，无需重命名</div>`; return; }
  if (!currentProjectDir || !currentFeature) {
    result.innerHTML = `<div class="dslw-unresolved">未绑定真实后端（缺 project_dir / feature），无法提交审批</div>`;
    return;
  }
  result.innerHTML = `<div class="dslw-empty"><span class="spinner"></span> 正在计算影响面…</div>`;
  try {
    const r = await proposeChange({
      kind: 'dsl_rename',
      project_dir: currentProjectDir,
      op: { feature: currentFeature, oldName: d.name, newName, producer: d.producer.id },
    });
    if (!r.success || !r.change) { result.innerHTML = `<div class="dslw-unresolved">提交失败：${esc(r.error || '未知')}</div>`; return; }
    const c = r.change;
    const summ = (c.summary || []).map((s) => `<span class="dslw-chip">${esc(s)}</span>`).join('');
    result.innerHTML = `
      <div class="dslw-ref-rename-proposal">
        <div class="dslw-ref-rename-phead"><span class="dslw-badge dslw-badge-info">干跑影响面</span><span class="dslw-approve-label">${esc(c.label)}</span></div>
        ${summ ? `<div class="dslw-approve-summary">${summ}</div>` : ''}
        ${diffHtml(c)}
        <div class="dslw-approve-actions">
          <button class="dslw-apv-btn primary" data-rename-approve="${esc(c.id)}"><i data-lucide="check"></i>通过审批 · 回写 DSL</button>
          <button class="dslw-apv-btn danger" data-rename-reject="${esc(c.id)}"><i data-lucide="x"></i>驳回</button>
        </div>
      </div>`;
    icons();
    result.querySelector<HTMLElement>('[data-rename-approve]')!.addEventListener('click', () => onRefRenameDecide(c.id, 'approve'));
    result.querySelector<HTMLElement>('[data-rename-reject]')!.addEventListener('click', () => onRefRenameDecide(c.id, 'reject'));
  } catch (e) {
    result.innerHTML = `<div class="dslw-unresolved">design-canvas API 异常：${esc((e as Error).message)}</div>`;
  }
}
async function onRefRenameDecide(id: string, action: 'approve' | 'reject') {
  if (!currentProjectDir) return;
  const result = $('#ref-rename-result');
  try {
    if (action === 'approve') {
      const r = await approveChange(currentProjectDir, id);
      if (r.success) {
        toast(`已重命名：${r.result || '回写完成'}`, 'check');
        if (result) result.innerHTML = `<div class="dslw-unresolved">${esc(r.result || '已回写 DSL')}</div>`;
        await reloadLiveAfterRename();
      } else {
        toast(`审批失败：${r.error || '未知'}`, 'alert');
        if (result) result.innerHTML = `<div class="dslw-unresolved">审批失败：${esc(r.error || '未知')}</div>`;
      }
    } else {
      const r = await rejectChange(currentProjectDir, id);
      toast(`已驳回：${r.result || '丢弃完成'}`, 'x');
      if (result) result.innerHTML = `<div class="dslw-unresolved">已驳回，未写盘</div>`;
    }
    refreshApprovals();
  } catch (e) {
    toast('design-canvas API 异常：' + (e as Error).message, 'alert');
  }
}
/** 代码体检 → 审批闭环：巨石报告点「提案拆分」→ 生成 split_plan 变更提案进代码审批（干跑预览，不落盘） */
async function proposeSplitPlan(btn: HTMLElement) {
  const path = btn.dataset.path || '';
  const name = btn.dataset.name || '';
  const lines = Number(btn.dataset.lines || 0);
  if (!path || !name) { toast('拆分提案缺参数', 'circle-x'); return; }
  if (!currentProjectDir || !currentFeature) {
    toast('未绑定真实后端（缺 project_dir / feature），无法提交拆分提案', 'circle-x');
    return;
  }
  try {
    const r = await proposeChange({
      kind: 'split_plan',
      project_dir: currentProjectDir,
      op: { feature: currentFeature, file: path, suggested_name: name, est_lines: lines },
      submitter: '代码体检',
    });
    if (r.success && r.change) {
      toast(`已生成拆分提案：${name}（可在代码审批中通过/驳回）`, 'git-branch');
    } else {
      toast(`提案失败：${r.error || '未知错误'}`, 'circle-x');
    }
  } catch (e) {
    toast(`提案失败：${(e as Error).message}`, 'circle-x');
  }
}
/** 一键批量生成拆分提案：遍历当前档位所有可拆分文件，逐个生成 split_plan（后端自动去重，跳过已 pending 的） */
async function bulkSplitProposals(btn: HTMLButtonElement) {
  const modeId = (btn.dataset.mode || health.active) as HealthModeId;
  const m = health.modes[modeId]?.monolith;
  if (!m || !currentProjectDir || !currentFeature) { toast('体检数据未就绪，无法批量拆分', 'circle-x'); return; }
  const targets = m.reports.filter((r) => r.communities.length);
  const total = targets.reduce((s, r) => s + r.communities.length, 0);
  if (!total) { toast('当前档位没有可拆分的文件', 'circle-x'); return; }
  const modeLabel = HEALTH_MODES.find((x) => x.id === modeId)?.label ?? modeId;
  if (!window.confirm(
    `为当前「${modeLabel}」档生成 ${total} 条拆分提案（${targets.length} 个文件），全部进代码审批，待你逐个通过/驳回。\n生成仅做语法门干跑预览，不写文件；已在审批中的同名提案会自动跳过。\n确定生成？`)) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = `生成中…（${targets.length} 文件 / ${total} 提案）`;
  let made = 0, dup = 0, failed = 0;
  try {
    for (const r of targets) {
      for (const c of r.communities) {
        try {
          const res = await proposeChange({
            kind: 'split_plan',
            project_dir: currentProjectDir,
            op: { feature: currentFeature, file: r.path, suggested_name: c.suggested_name, est_lines: c.est_lines },
            submitter: '代码体检·批量',
          });
          if (res.success) { res.duplicate ? dup++ : made++; }
          else failed++;
        } catch { failed++; }
      }
    }
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
  toast(made
    ? `已生成 ${made} 条拆分提案${dup ? `（跳过 ${dup} 条已在审批中）` : ''}${failed ? `（失败 ${failed}）` : ''} —— 到代码审批中逐个处理`
    : (dup ? `没有新提案：${dup} 条已在审批中` : `生成失败 ${failed} 条`), made ? 'git-branch' : 'circle-x');
}
async function reloadLiveAfterRename() {
  try {
    const live = await resolveLiveSource();
    if (!live) return;
    currentProjectDir = live.projectDir;
    currentFeature = live.source.id.startsWith('live:') ? live.source.id.slice(5) : null;
    loadProject(live.source.project, true, live.source.rawDsl, true);
    refreshRegistry(false);
    if (state.refName) renderRefPanel(refData()!); // 图谱保持开启，面板刷新为新名
    toast('已刷新画布到重命名后的 DSL', 'refresh-cw');
  } catch { /* 刷新失败保持现状，不打断审批流程 */ }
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
// —— 演示模式：把编辑 IR 树交给数据处理层，以 Archify 为内置能力一次产出 5 类 showcase
//   图各一张（architecture/workflow/sequence/dataflow/lifecycle），iframe 逐类展示。
//   派生只读，不写回编辑真源；官方 CLI validate/deliver，不设内置渲染兜底。 ——
type ArchifyDiagramType = 'architecture' | 'workflow' | 'sequence' | 'dataflow' | 'lifecycle';
/** 当前展示的图类型 */
let archifyType: ArchifyDiagramType = 'architecture';
/** 最近一次后端返回的 5 类交付清单（切换类型直接切 iframe，不重 POST） */
let archifyManifest: ArchifyDemoResult['manifest'] | null = null;
function openArchifyDemo() {
  archifyManifest = null;
  const box = $('#archify')!;
  box.hidden = false;
  $('#archify-stage')!.innerHTML = '<div class="dslw-archify-empty">正在生成 Archify 5 类官方视图…</div>';
  const b = $('#archify-badge');
  if (b) b.textContent = 'Archify showcase · 5 类图';
  presentArchify(currentView(), { feature: currentFeature }).catch((e: unknown) => {
    $('#archify-stage')!.innerHTML = '<div class="dslw-archify-empty">生成失败：' + esc((e as Error)?.message || e) + '</div>';
  });
}
/** 调后端数据处理层：一次交付 5 类 showcase 图，按当前类型在 iframe 展示官方 HTML */
function presentArchify(ir: ArchifyTreeInput, opts?: { feature?: string | null }): Promise<void> {
  const stage = $('#archify-stage')!;
  return renderArchifyDemo(ir, opts)
    .then((r: ArchifyDemoResult) => {
      archifyManifest = r.manifest;
      stage.scrollTop = 0;
      renderArchifyCurrent(stage);
    });
}
/** 按当前类型把已交付 HTML 渲染进 stage（切换类型复用，不重 POST） */
function renderArchifyCurrent(stage: HTMLElement) {
  const item = (archifyManifest || []).find((m) => m.type === archifyType);
  if (item?.delivered && item.htmlPath) {
    const base = API_BASE.replace(/\/+$/, '');
    const file = item.htmlPath.replace(/\\/g, '/').split('/').pop() || '';
    stage.innerHTML = `<iframe class="dslw-archify-frame" src="${base}/${encodeURIComponent(file)}" title="Archify ${archifyType}"></iframe>`;
  } else {
    stage.innerHTML = '<div class="dslw-archify-empty">该类型未交付官方视图：' + esc(item?.note || '未知原因') + '</div>';
  }
}
function bindStatic() {
  $('#zoom-in')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom * 1.15); applyTransform(); });
  $('#zoom-out')!.addEventListener('click', () => { state.zoom = clampZoom(state.zoom / 1.15); applyTransform(); });

  $('#ai-regenerate')!.addEventListener('click', async () => {
    await aiRegenerate();
  });
  $('#sync-finalize')!.addEventListener('click', () => {
    if (!state.safeMode) { toast('安全模式已关闭：已直接回写代码', 'check'); return; }
    captureVersion('finalize', ['来源接线已并入定稿版本']);
    toast('已生成定稿变更清单，等待你逐层确认', 'shield-check');
  });

  $('#archify-demo')!.addEventListener('click', openArchifyDemo);
  $('#archify-close')!.addEventListener('click', () => { $('#archify')!.hidden = true; });
  // 函数级大纲悬浮抽屉：点击打开（首次拉取）→ 隐藏
  const fnBox = $('#fn-outline')!;
  const fnBody = $('#fn-outline-body')!;
  $('#fn-outline-btn')!.addEventListener('click', () => {
    const opening = fnBox.hidden;
    if (!opening) { fnBox.hidden = true; return; }
    fnBox.hidden = false;
    // 首次打开真正拉数据；重复打开但已加载则只显示
    if (!fnBody.dataset.loaded || fnBody.dataset.forFeature !== currentFeature) {
      delete fnBody.dataset.loaded;
      void openFnOutline(fnBody, { feature: currentFeature, projectDir: currentProjectDir })
        .then(() => { fnBody.dataset.loaded = '1'; fnBody.dataset.forFeature = currentFeature ?? ''; })
        .catch(() => { delete fnBody.dataset.loaded; });
    }
  });
  $('#fn-outline-close')!.addEventListener('click', () => { fnBox.hidden = true; });
  // 功能线大屏面板：每次动态建全屏浮层（投大屏）
  $('#fn-line-btn')!.addEventListener('click', () => {
    if (!currentFeature) { toast('未选中项目，无法生成功能线', 'circle-x'); return; }
    const overlay = document.createElement('div');
    overlay.className = 'dslw-fnline';
    overlay.id = 'fn-line';
    overlay.innerHTML = `<div class="fl-overlay">
        <div class="fl-ovhead"><span class="fl-ovtitle">功能线 · 大屏点位</span><button class="fl-ovclose" aria-label="关闭">✕</button></div>
        <div class="fl-ovbody"></div>
      </div>`;
    overlay.addEventListener('click', (ev) => { if ((ev.target as HTMLElement).classList.contains('fl-ovclose')) overlay.remove(); });
    document.body.appendChild(overlay);
    const bodyEl = overlay.querySelector<HTMLElement>('.fl-ovbody')!;
    void openFnLine(bodyEl, { feature: currentFeature, projectDir: currentProjectDir }).catch(() => {
      bodyEl.innerHTML = '<div class="fl-empty">功能线加载失败（未选中项目或后端不可达）。</div>';
    });
  });
  // 项目切换时，函数抽屉缓存失效（下次打开重拉）
  const invalidateFn = () => { delete fnBody.dataset.loaded; };
  window.addEventListener('dslw-feature-changed', invalidateFn);
  // 图类型切换：5 类 showcase 已一次生成，只切 iframe，不重 POST
  $('#archify-type')!.addEventListener('change', (e) => {
    const t = (e.currentTarget as HTMLSelectElement).value as ArchifyDiagramType;
    if (!(['architecture', 'workflow', 'sequence', 'dataflow', 'lifecycle'] as string[]).includes(t)) return;
    archifyType = t;
    const stage = $('#archify-stage')!;
    if (archifyManifest) { renderArchifyCurrent(stage); return; }
    void presentArchify(currentView(), { feature: currentFeature });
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
  $('#panel-trigger')!.addEventListener('click', () => {
    if (panel.classList.contains('is-open')) { panel.classList.remove('is-open'); return; }
    // 无选中内容/无引用图谱：不打开空壳面板（没有 X 可关），改为提示先选节点
    if (!state.selectedId && !refData()) { toast('先在沙盘点击一个节点，右侧面板展示详情、问题与参数', 'mouse-pointer-click'); return; }
    renderPanel();
  });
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

  // 数据源切换改「易读(讲解) / 专业」模式按钮：由 setupModeToggle 注册（等 init 数据源就绪）

  // 项目管理：导入新项目（目录选择 → 上传 → 自动切到新项目）+ 切换要追踪的 DSL 项目
  const importBtn = $('#import-project-btn');
  const dirInput = $('#import-dir-input') as HTMLInputElement | null;
  importBtn?.addEventListener('click', () => dirInput?.click());
  dirInput?.addEventListener('change', () => void importNewProject());
  const pathInput = $('#import-path-input') as HTMLInputElement | null;
  const pathBtn = $('#import-path-btn');
  pathBtn?.addEventListener('click', () => void importLocalPath());
  pathInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') void importLocalPath(); });
  const projSwitch = $('#project-switch') as HTMLSelectElement | null;
  projSwitch?.addEventListener('change', () => {
    const f = projSwitch.value;
    if (!f) return;
    projSwitch.disabled = true;
    void switchToFeature(f)
      .catch((e) => toast(`切换项目失败：${(e as Error).message}`, 'circle-x'))
      .finally(() => { projSwitch.disabled = false; });
  });
  void refreshProjectList();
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
  // 卡片上的「跳转到文件」按钮同样处理：不选中卡片，直接在文件管理器中定位（独立 data-node-reveal，不会被全局 click 委托重复触发）
  const revealBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-node-reveal]');
  if (revealBtn) {
    e.preventDefault();
    e.stopPropagation();
    const p = revealBtn.dataset.nodeReveal || '';
    if (!currentProjectDir) { toast('未绑定真实后端（缺 project_dir），无法定位文件', 'circle-x'); return; }
    void revealFile(currentProjectDir, p)
      .then((abs) => toast(abs ? `已在文件管理器中定位：${abs}` : '定位失败（后端未响应）', abs ? 'folder-open' : 'circle-x'))
      .catch(() => toast('定位失败', 'circle-x'));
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
  try { nodesLayer.setPointerCapture(e.pointerId); } catch { /* 捕获挂到节点层：selectNode 只重建节点 DOM，层本身不重建，拖动全程事件路由不丢 */ }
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
  reflowAnchored(); // 阶段 C：锚定此节点的批注跟随拖动
});
function endDrag() {
  const d = state.dragging;
  if (d?.type === 'node') {
    if (d.moved) toast('已调整节点位置', 'move');
    world.classList.remove('canvas-dragging');
    nodesLayer.querySelectorAll('.dslw-node').forEach((n) => n.classList.remove('is-dragging'));
    renderMinimap();
    renderConnections();
    reflowAnchored();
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
// 代码体检：点击文件名 → 系统文件管理器定位（data-reveal，后端 /api/reveal-file）
document.addEventListener('click', (e) => {
  const r = (e.target as HTMLElement).closest<HTMLElement>('[data-reveal]');
  if (!r) return;
  e.stopPropagation();
  const p = r.dataset.reveal || '';
  if (!currentProjectDir) { toast('未绑定真实后端（缺 project_dir），无法定位文件', 'circle-x'); return; }
  void revealFile(currentProjectDir, p)
    .then((abs) => toast(abs ? `已在文件管理器中定位：${abs}` : '定位失败（后端未响应）', abs ? 'folder-open' : 'circle-x'))
    .catch(() => toast('定位失败', 'circle-x'));
});
// 代码体检 → 审批闭环：巨石/层违规条目一键生成拆分提案进代码审批（data-propose-split）
document.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-propose-split]');
  if (!b) return;
  e.stopPropagation();
  void proposeSplitPlan(b);
});
// 代码体检 → 审批闭环：当前档位一键批量生成全部拆分提案（data-bulk-split）
document.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-bulk-split]');
  if (!b) return;
  e.stopPropagation();
  void bulkSplitProposals(b as HTMLButtonElement);
});

/* ================= 版本滑条 ================= */
const thumb = $('#slider-thumb')!;
const overlay = $('#swap-overlay')!;
thumb.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  // 悬浮层文案来自真实版本栈：最新 AI 建议版本名；无则明示
  const ai = [...state.versions].reverse().find((v) => v.source === 'ai');
  const banner = $('#swap-banner'), note = $('#swap-note');
  if (banner) banner.textContent = ai ? `预览 AI 建议版本 ${ai.name}` : '暂无 AI 建议版本';
  if (note) note.textContent = ai ? `松开按钮回到当前版本 ${state.versions[state.versions.length - 1]?.name ?? ''}` : 'AI 建议版本来自「AI 重新生成」';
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
  // 阶段 B · P2：选中节点即退出数据名引用图谱（画布高亮一并清除，面板切回节点详情）
  const exitingRef = !!state.refName;
  if (exitingRef) state.refName = null;
  if (state.selectedId === id) {
    if (exitingRef) { renderNodes(); renderPanel(); renderConnections(); refreshRegistry(false); }
    panel.classList.add('is-open');
    return;
  }
  state.selectedId = id;
  renderNodes();
  renderPanel();
  renderConnections(); // 埋点：选中才亮起来源/去向
  if (!opts?.suppressToast) toast(`正在查看：${currentView().nodes.find((x) => x.id === id)?.label}`, 'pointer');
}
function clearSelection() {
  state.selectedId = '';
  state.refName = null; // 阶段 B · P2：点空白同时退出引用图谱（取消高亮）
  // 无选中内容：收起右侧面板并清空，避免「空壳面板」残留、遮住右上角画布控件
  panel.classList.remove('is-open');
  panel.innerHTML = '';
  renderNodes();
  renderConnections(); // 收起埋点
}

function openSidebar() { $('#sidebar')!.classList.add('is-open'); $('#backdrop')!.classList.add('is-visible'); }
function closeSidebar() { $('#sidebar')!.classList.remove('is-open'); $('#backdrop')!.classList.remove('is-visible'); }

/* ================= 初始化 ================= */
async function init() {
  bindStatic();
  // M1 · 四层下钻导航优先：拉后端 overview + mind-map-teach（这是什么软件→功能→实现路径→文件），
  // 首页默认展示「软件介绍」根层，逐级下钻到功能/路径/文件。失败回退实时 DSL → 本地快照（不黑屏）。
  let navSource: DataSource | null = null;
  try {
    const metas = await listFeatures();
    // 默认挑「体量最大」的真实 feature（过滤空壳/测试夹具），而不是盲目取列表第一个 ——
    // 否则 death-source-fixture 这类夹具会因 mtime 最新排到前面而抢走 design-canvas 真实项目。
    const top = pickBestFeature(metas);
    if (top) {
      const feat = top.feature;
      navSource = await resolveNavSource(feat);
      if (navSource) {
        const meta = await getFeatureMeta(feat);
        currentProjectDir = meta?.source_root || null;
        currentFeature = feat;
        navSourceEntry = navSource;
        loadProject(navSource.project, true, navSource.rawDsl, true);
        toast(`已加载四层导航 · ${navSource.label}`, 'compass');
        (window as any).__dslwLive = { connected: true, source: navSource.id, feature: currentFeature, projectDir: currentProjectDir };
        // 专业模式数据源（完整真实 DSL，含 flow/数据名注册表）也拉一份挂好 —— 来源接线 / 探针 / 运行时契约依赖 flow；
        // 两者进同一四层导航管线，仅由「易读/专业」切换按钮在 UI 上呈现。默认停在易读(讲解)。
        try {
          const live = await resolveLiveSource();
          if (live) liveSourceEntry = live.source;
        } catch { /* 忽略：四层导航已可用 */ }
      }
    }
  } catch { /* 后端不可达：忽略，走实时/本地回退 */ }
  if (!navSource) {
    const live = await resolveLiveSource();
    if (live) {
      currentProjectDir = live.projectDir;
      currentFeature = live.source.id.startsWith('live:') ? live.source.id.slice(5) : null;
      liveSourceEntry = live.source;
      loadProject(live.source.project, true, live.source.rawDsl, true);
      toast(`已连接 design-canvas API · ${live.source.label}`, 'database');
      (window as any).__dslwLive = { connected: true, source: live.source.id, feature: currentFeature, projectDir: live.projectDir };
    } else {
      // 前端已不内置本地 DSL 快照（Agent-shell 上下文传送带已下掉）：无后端时渲染空态，不假装有本地数据
      loadProject(EMPTY_PROJECT, true, undefined, true);
      toast('未连接 design-canvas API，无法加载数据', 'error');
      (window as any).__dslwLive = { connected: false };
    }
  }
  // 阶段 C · 批注层：挂载 SVG 覆盖层（world 内 z 轴最高、默认 pointer-events:none），
  // 真实后端则加载该 feature 的 canvas_notes；离线仅内存
  initAnnotations({
    state,
    viewport,
    world,
    canvas: canvasEl,
    nodesLayer,
    feature: () => currentFeature,
    nodePos: (id) => {
      const p = state.pos.get(id);
      if (p) return { x: p.x, y: p.y };
      const n = currentView().nodes.find((x) => x.id === id);
      return n ? { x: n.x, y: n.y } : undefined;
    },
    hitNode: (wx, wy) => {
      for (const n of currentView().nodes) {
        const w = Math.min(n.w || 240, 240);
        const h = state.heights.get(n.id) ?? n.h ?? 80;
        if (wx >= n.x && wx <= n.x + w && wy >= n.y && wy <= n.y + h) return n.id;
      }
      return undefined;
    },
    nodeLabel: (id) => currentView().nodes.find((x) => x.id === id)?.label ?? '',
    applyTransform,
    toast,
  });
  void loadNotes(currentFeature);
  // 基线版本：当前 DSL 快照，作为版本历史的第一条
  state.versions.push({
    name: 'v1', time: fmtTime(Date.now()), ts: Date.now(), source: 'baseline',
    nodeCount: countNodes(state.project.root), viewCount: 1 + subtreeCount(state.project.root),
    changes: ['基线快照：design-canvas DSL 归一化导入'],
    contract: structuredClone(state.contract), // 基线契约快照，供版本差异对比
  });
  renderProjectStatus();
  setupModeToggle();
  void refreshProjectList(currentFeature ?? undefined); // 项目下拉标记当前 feature，供切换/导入后追踪
  updateSideBadges();
}

/* —— 「易读(讲解四层导航) / 专业(完整真实 DSL)」模式切换：同一四层导航管线，仅喂入原始数据不同 —— */
function setupModeToggle() {
  const wrap = $('#mode-toggle');
  if (!wrap) return;
  const btns = wrap.querySelectorAll<HTMLButtonElement>('.dslw-seg-btn');
  const mark = (m: string) => btns.forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  refreshModeToggle(); // 项目切换后由 refreshModeToggle 统一刷新可用态/说明
  wrap.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.dslw-seg-btn');
    if (!b || b.disabled) return;
    const mode = b.dataset.mode;
    const src = mode === 'readable' ? navSourceEntry : liveSourceEntry;
    if (!src) { toast(mode === 'readable' ? '讲解导航未就绪' : '完整 DSL 未就绪', 'circle-x'); return; }
    mark(mode!);
    if (mode === 'pro' && src.id.startsWith('live:')) {
      // 专业模式源以 live: 前缀标识真实 feature，供探针真回放定位；projectDir 两源同 feature 不变
      currentFeature = src.id.slice(5);
    }
    (window as any).__dslwLive = { connected: true, source: src.id, feature: currentFeature, projectDir: currentProjectDir };
    loadProject(src.project, false, src.rawDsl, true);
    pushLog('data', `${mode === 'readable' ? '易读模式' : '专业模式'}：${src.label}`);
    // 注意：loadProject 内部已 toast「已切换到…」，这里不再重复提示（修复切换弹两个 tip）
  });
}

/* —— 按当前 navSourceEntry/liveSourceEntry 刷新模式按钮的可用态与悬浮说明（项目切换后调用） —— */
function refreshModeToggle() {
  const wrap = $('#mode-toggle');
  if (!wrap) return;
  wrap.querySelectorAll<HTMLButtonElement>('.dslw-seg-btn').forEach((b) => {
    const src = b.dataset.mode === 'readable' ? navSourceEntry : liveSourceEntry;
    b.disabled = !src;
    b.title = src
      ? (b.dataset.mode === 'readable' ? '易读模式：LLM 讲解式四层导航（通俗）' : '专业模式：完整真实 DSL（数据流/探针/契约全量）')
      : (b.dataset.mode === 'readable' ? '讲解导航未就绪（缺 overview/teach）' : '完整 DSL 未就绪');
  });
}

/* ================= 验收/自测钩子 =================
   仅暴露给自动化验证脚本（verify_*.py）与人工验收，不参与业务路径。
   seedBugDemo()：给首张契约卡注入一条 unexpected 轨迹，复现场景检验
   异常哨兵红角标 / 问题清单置顶「疑似bug」。真实数据无疑似bug时哨兵休眠、不误报。 */
(window as any).__dslwContract = {
  state,
  buildContract, applyProbeObservation, renderAll,
  gridLayout,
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
// 阶段 B · P0 自测钩子：注入一份坏 DSL 重载，观察画布当场标红 + 校验横幅。
// 供验证脚本：__dslwValidation.broken() / .restore()
(window as any).__dslwValidation = {
  state,
  validateDSL,
  loadProject,
  _saved: null as unknown | null,
  broken(): boolean {
    if (state.rawDsl === undefined) return false;
    const bad = JSON.parse(JSON.stringify(state.rawDsl));
    // 只挑「当前顶层视图可见」的节点来破坏，保证画布当场能看见标红
    const topIds = new Set(state.project.root.nodes.map((n: IRNode) => n.id));
    const targets = (bad.geometry?.nodes || []).filter((n: any) => topIds.has(n.id));
    // schema 违规：把首节点 x 改成字符串；语义违规：次节点 id 与首节点重复 + 加一条悬空边
    if (targets.length) {
      targets[0].x = 'not-a-number';
      if (targets[1]) targets[1].id = targets[0].id;
    }
    bad.geometry.edges = bad.geometry.edges || [];
    bad.geometry.edges.push({ id: 'bad_edge', from: 'ghost-node', to: targets[0]?.id || 'n0', label: 'flow' });
    this._saved = state.rawDsl;
    loadProject(state.project, false, bad);
    return true;
  },
  restore(): boolean {
    if (this._saved === null) return false;
    loadProject(state.project, false, this._saved);
    this._saved = null;
    return true;
  },
};
// 阶段 B · P2 自测钩子：数据名引用图谱（驱动验证脚本，不参与业务路径）
(window as any).__dslwRef = {
  state,
  refData,
  toggleRefGraph,
  clearRefGraph,
};
init();