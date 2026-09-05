/* ============================================================
   normalize —— 胶水层：把任意形态的 design-canvas DSL 归一化为 IR
   关键思想：
   · 只抽取 类型/标签/层级/关系/语义/流动，不逐条沿袭坐标(有则尊重)
   · contains/细分子图 → 递归 children（"细分展开顶层"）
   · detail/host → 挂在宿主容器之下（详细视图才显示）
   · annotations → 问题清单；semantic.files → 代码面板；shapes → 输入输出
   ============================================================ */
import type {
  IREdge, IRNode, IRPanel, IRProject, IRView, IRStatus, IRNodeRuntime, IRNodeDecision, RuntimeTraceStep,
} from '../ir/types';

/* —— 原始 DSL 的宽松类型（以 design-canvas DSL 为准）—— */
interface RawNode {
  id: string; label?: string; x?: number; y?: number; width?: number; height?: number;
  type?: string; description?: string; layer?: string; host?: string;
  style?: { bg?: string; color?: string; borderRadius?: number; border?: string };
  sub_dsl?: any;
  shapes?: { in?: object; out?: object };
  decision?: { summary?: string; rationale?: string; status?: string; thread?: string; tags?: string[]; author?: string; updated_at?: string };
  decision_history?: Array<{ at?: string; author?: string; decision?: { summary?: string } }>;
}
interface RawEdge {
  id?: string; from: string; to: string; label?: string;
  style?: { stroke?: string; strokeDasharray?: string };
  intent?: { reason?: string; boundary?: string };
}
interface RawGeo { layout?: string; width?: number; height?: number; nodes: RawNode[]; edges: RawEdge[] }
interface RawDsl {
  id?: string; title?: string; status?: string; type?: string;
  geometry: RawGeo;
  semantic?: { files?: Array<{ id: string; path: string; responsibility: string; expected_apis?: Array<{ signature: string }>; expected_deps?: string[] }> };
  annotations?: Array<{ id?: string; target_id?: string; text?: string; author?: string }>;
  animations_v2?: { flows?: any[] };
  meta?: { goals?: Array<{ id?: string; title: string; description?: string; status?: string }>; [k: string]: unknown };
}

/* —— 工具 —— */
function pick<T>(a: T | undefined | null, b: T): T { return a === undefined || a === null ? b : a; }

/* ============================================================ */
/* 单图归一化：nodes/edges -> 树（父母关系）+ 顶层 + 子图          */
/* ============================================================ */
function build(rootRaw: RawNode[], edgesRaw: RawEdge[], parentId: string | null) {
  const nodeById = new Map<string, RawNode>();
  rootRaw.forEach((n) => nodeById.set(n.id, n));

  // 收集边
  const edges = edgesRaw.map((e, i) => ({
    id: e.id || `e_${i}`, from: e.from, to: e.to, label: e.label || '',
    kind: (e.label || '').toLowerCase().includes('contains') ? 'contains' as const : 'flow' as const,
    stroke: e.style?.stroke, dash: e.style?.strokeDasharray,
    intent: e.intent, // 边级设计意图（overlay ③）：A 为何依赖 B / 边界归属
  }));
  const isContains = (e: IREdge) => e.kind === 'contains';

  // 父母推断：优先 detail.host；否则 contains 边的 from
  const parentOf = new Map<string, string>();
  edges.filter(isContains).forEach((e) => {
    parentOf.set(e.to, e.from);
  });
  rootRaw.forEach((n) => {
    if (n.layer === 'detail' && n.host) parentOf.set(n.id, n.host);
  });

  const children = new Map<string, RawNode[]>();
  rootRaw.forEach((n) => {
    const p = parentOf.get(n.id);
    if (p) {
      const arr = children.get(p) || [];
      arr.push(n); children.set(p, arr);
    }
  });

  // 顶层节点 = 无父母 且 就是这一级（含递归进来时过滤到本级）
  const mine = parentId
    ? rootRaw.filter((n) => parentOf.get(n.id) === parentId)
    : rootRaw.filter((n) => !parentOf.has(n.id));
  const mineIds = new Set(mine.map((n) => n.id));

  // 端点若不在可见层 → 投影到可视层最近节点。跨容器 / 中间容器上的语义边（如
  // dir_internal_hub<->dir_internal_memory 的双向 imports 回环）端点常是折叠进树的
  // 子容器；优先沿 contains 树「向上」找最近可视祖先（保住容器关系），无则向下找
  // 最近可视后代。否则这些回环边因端点不可见被过滤，视觉隐没。
  const parentTo = new Map<string, string>();
  for (const [p, kids] of children) for (const k of kids) parentTo.set(k.id, p);
  const projectToVisible = (id: string): string | null => {
    if (mineIds.has(id)) return id;
    // 向上：第一个可视祖先（容器关系优先）
    let cur = id;
    let guard = 0;
    while (cur && parentTo.has(cur) && guard++ < 64) {
      cur = parentTo.get(cur)!;
      if (mineIds.has(cur)) return cur;
    }
    // 向下：第一个可视后代（代表子节点）
    const stack = children.get(id) ?? [];
    while (stack.length) {
      const c = stack.shift()!;
      if (mineIds.has(c.id)) return c.id;
      stack.push(...(children.get(c.id) ?? []));
    }
    return null;
  };

  // 本视图要画的边：非 contains 且两端都能在可视层解析。跨容器边投影到代表子节点，
  // 保留回环（双向/成对）——只要投影后两端仍不同，就作为实边画出来（dir_* 互引可见）。
  const drawEdges: IREdge[] = [];
  for (const e of edges) {
    if (isContains(e)) continue;
    const f = projectToVisible(e.from);
    const t = projectToVisible(e.to);
    if (f === null || t === null || f === t) continue; // 任一端不可见或退化成自环 → 不画
    drawEdges.push({ ...e, from: f, to: t, active: e.stroke ? true : undefined });
  }

  return { mine, children, nodeById, drawEdges };
}

// 单节点 -> IRNode（面板/子图递归）
function toIRNode(
  n: RawNode,
  children: Map<string, RawNode[]>,
  nodeById: Map<string, RawNode>,
  sources: { ds: RawDsl; annotations: Array<{ target_id?: string; text?: string }>; files: any[] },
): IRNode {
  const directKids = children.get(n.id) || [];
  const kidsView = directKids.length
    ? buildViewFromIds(directKids, nodeById, sources, n.id, children)
    : undefined;

  // 本节点自有决策（单点所有，不向上复制；上层投影时递归收集）
  const decisions = nodeDecisions(n);
  // 面板
  const panel = makePanel(n, sources);

  // 源码文件：semantic.files 里 id 匹配该节点 → 记录相对路径，供卡片「跳转到文件」定位
  const fileHit = sources.files.find((f) => f.id === n.id);
  const filePath = fileHit && fileHit.path ? String(fileHit.path) : undefined;

  // 状态
  let status: IRStatus = 'ok';
  let statusText = '正常';
  const hasAnno = sources.annotations.some((a) => a.target_id === n.id);
  if (n.type === 'llm') { status = 'info'; statusText = 'AI 参与'; }
  if (n.shapes && (n.shapes.in || n.shapes.out)) { status = 'info'; statusText = '含端口'; panel.io = panel.io || ioOf(n); }
  if (kidsView) { status = 'info'; statusText = '可展开'; panel.badge = { text: '可展开', cls: 'dslw-badge-info' }; }
  if (hasAnno) { status = 'warn'; statusText = '有注记'; panel.badge = { text: '有注记', cls: 'dslw-badge-warn' }; }

  return {
    id: n.id,
    label: n.label || n.id,
    role: n.type || 'normal',
    type: n.type || 'node',
    layer: (n.layer as any) || 'main',
    status, statusText,
    x: n.x ?? 0, y: n.y ?? 0,
    w: n.width ?? 160, h: n.height ?? 44,
    hasPos: n.x !== undefined && n.y !== undefined,
    style: n.style?.bg ? { accent: n.style.bg } : undefined,
    shapes: n.shapes ? { in: n.shapes.in ? JSON.stringify(n.shapes.in, null, 2) : undefined, out: n.shapes.out ? JSON.stringify(n.shapes.out, null, 2) : undefined } : undefined,
    file: filePath,
    children: n.sub_dsl ? buildSubDsl(n.sub_dsl) : kidsView,
    panel,
    ...(decisions.length ? { decisions } : {}),
  };
}

/** 本节点自有决策：DSL node.decision（当前版）+ decision_history（版本史）→ 一条 IRNodeDecision */
function nodeDecisions(n: RawNode): IRNodeDecision[] {
  const d = n.decision;
  if (!d || !d.summary) return [];
  return [{
    summary: d.summary,
    rationale: d.rationale,
    status: d.status,
    thread: d.thread,
    author: d.author,
    updated_at: d.updated_at,
    versions: (n.decision_history ?? []).map((h) => ({ at: h.at ?? '', author: h.author, summary: h.decision?.summary ?? '' })),
  }];
}

// 直接子集组成的子图（contains 展开）
function buildViewFromIds(
  kids: RawNode[],
  nodeById: Map<string, RawNode>,
  sources: { ds: RawDsl; annotations: Array<{ target_id?: string; text?: string }>; files: any[] },
  hostId: string,
  children: Map<string, RawNode[]>,
): IRView {
  const ids = new Set(kids.map((k) => k.id));
  const edges = sources.ds.geometry.edges
    .filter((e) => !(e.label || '').toLowerCase().includes('contains') && ids.has((e as any).from) && ids.has((e as any).to))
    .map((e, i) => ({ id: (e as any).id || `ce_${i}`, from: e.from, to: e.to, label: e.label || '', kind: 'flow' as const, stroke: e.style?.stroke, dash: e.style?.strokeDasharray, intent: e.intent }));
  const irNodes = kids.map((k) => toIRNode(k, children, nodeById, sources));
  const w = (sources.ds.geometry.width || 1200);
  const h = Math.max((sources.ds.geometry.height || 800), Math.max(...kids.map((k) => (k.y || 0) + (k.height || 40))) + 60);
  return { id: hostId, label: '', width: w, height: h, layout: 'sub', nodes: irNodes, edges };
}

// sub_dsl 独立内嵌图
function buildSubDsl(dsl: RawDsl): IRView {
  const { mine, children, nodeById, drawEdges } = build(dsl.geometry.nodes, dsl.geometry.edges, null);
  const nodes = mine.map((n) => toIRNode(n, children, nodeById, { ds: dsl, annotations: dsl.annotations || [], files: dsl.semantic?.files || [] }));
  return {
    id: dsl.id || 'sub', label: dsl.title || '',
    width: dsl.geometry.width || 1200, height: dsl.geometry.height || 800,
    layout: dsl.geometry.layout || 'free', nodes, edges: drawEdges,
  };
}

/* —— 面板构建 —— */
function ioOf(n: RawNode) {
  const input = n.shapes?.in ? JSON.stringify(n.shapes.in, null, 2) : '';
  const output = n.shapes?.out ? JSON.stringify(n.shapes.out, null, 2) : '';
  return { input, output };
}
function makePanel(n: RawNode, sources: { ds: RawDsl; annotations: Array<{ target_id?: string; text?: string }>; files: any[] }): IRPanel {
  const annos = sources.annotations.filter((a) => a.target_id === n.id && a.text);
  const files = sources.files.filter((f) => f.id === n.id);
  const issues = annos.map((a, i) => ({
    id: `anno_${n.id}_${i}`, tag: '注记', tagCls: 'dslw-badge-warn' as const,
    title: a.text!.slice(0, 30), desc: a.text!, severe: false,
  }));
  const code = files.map((f) => ({
    id: f.id, path: f.path, responsibility: f.responsibility,
    apis: (f.expected_apis || []).map((a: any) => a.signature),
    deps: f.expected_deps || [],
  }));
  const io = ioOf(n);
  const subTitle = n.sub_dsl?.title ? `内含子图「${n.sub_dsl.title}」` : `节点 ${n.id}`;
  return {
    badge: { text: '组件', cls: 'dslw-badge-gray' },
    title: n.label || n.id,
    subtitle: n.description || subTitle,
    statusText: '—',
    explain: n.description ? { what: n.description, why: '该节点由真实 DSL 解析而来，详见输入输出/代码面板。' } : undefined,
    issues,
    params: [],
    code: code.length ? code : undefined,
    io: io.input || io.output ? io : undefined,
  };
}

/* —— 顶层入口 —— */
export function normalizeProject(raw: RawDsl): IRProject {
  const annotations = raw.annotations || [];
  const files = raw.semantic?.files || [];
  const sources = { ds: raw, annotations, files };

  let root: IRView;
  if (raw.geometry) {
    const { mine, children, nodeById, drawEdges } = build(raw.geometry.nodes, raw.geometry.edges, null);
    const nodes = mine.map((n) => toIRNode(n, children, nodeById, sources));
    root = {
      id: raw.id || 'root', label: raw.title || '',
      width: pick(raw.geometry.width, 1200), height: Math.max(pick(raw.geometry.height, 800), topSpan(nodes)),
      layout: raw.geometry.layout || 'free', nodes, edges: drawEdges,
    };
  } else {
    root = { id: 'empty', label: '空', width: 1200, height: 700, layout: 'empty', nodes: [], edges: [] };
  }
  // 附上真实运行事件（animations_v2.flows → 节点 runtime：真实数据名 + 可重放轨迹）
  enrichRuntime(raw, root);
  return {
    id: raw.id || 'proj', title: raw.title || '未命名项目', status: raw.status || 'draft', root, datasource: 'design-canvas DSL',
    goals: raw.meta?.goals, // 结构化目标（feature 级，overlay 缺口④ → base meta.goals）
  };
}
function topSpan(nodes: IRNode[]): number {
  let max = 0;
  nodes.forEach((n) => { max = Math.max(max, n.y + n.h + 40); });
  return max;
}

/* ================= 运行时（局部探针数据源） ================= */
// 从 flows.value.fields 提炼"真实数据名"：递归找到第一处带 properties 的对象返回键名
function dataNameKeys(fields: any): string[] {
  if (!fields || typeof fields !== 'object') return [];
  if (fields.properties && typeof fields.properties === 'object') return Object.keys(fields.properties);
  if (fields.items) return dataNameKeys(fields.items);
  return [];
}
// 把 mock_results + errors + branches 重组成可重放的真实运行轨迹
function buildTrace(f: any): RuntimeTraceStep[] {
  const handler = f.handler || {};
  const errorByCode: Record<string, any> = {};
  (handler.errors || []).forEach((e: any) => { errorByCode[e.type] = e; });
  const okStep = (f.branches || []).find((b: any) => b.condition === 'else');
  return (f.mock_results || []).map((m: any): RuntimeTraceStep => {
    if (m.panic === true) {
      const e = errorByCode['panic'];
      return { outcome: 'panic', severity: 'unexpected', errorCode: 'panic', label: e?.log || 'panic — 潜在 bug' };
    }
    if (m.error && m.error.code) {
      const e = errorByCode[m.error.code];
      return { outcome: 'error', errorCode: m.error.code, severity: e?.severity || 'expected', label: e?.log || `错误 ${m.error.code}` };
    }
    return { outcome: 'ok', severity: 'expected', label: okStep?.value?.label || '正常' };
  });
}
// 把 animations_v2.flows 归一化到节点上：真实产出/接收数据名 + 异常轨迹
function enrichRuntime(dsl: RawDsl, root: IRView) {
  const flows = dsl.animations_v2?.flows || [];
  if (!flows.length) return;
  const byId = new Map<string, IRNode>();
  const walk = (v: IRView) => { v.nodes.forEach((n) => { byId.set(n.id, n); if (n.children) walk(n.children); }); };
  walk(root);
  const rt = new Map<string, IRNodeRuntime>();
  const cur = (id: string): IRNodeRuntime => { let r = rt.get(id); if (!r) { r = {}; rt.set(id, r); } return r; };
  const uniq = (a: string[], b: string[]) => Array.from(new Set([...(a || []), ...b]));
  flows.forEach((f: any) => {
    const names = dataNameKeys(f.value?.fields);
    if (f.from) { const r = cur(f.from); if (f.handler?.api) r.api = f.handler.api; if (names.length) r.emits = uniq(r.emits || [], names); }
    if (f.to && f.to !== f.from) { const r = cur(f.to); if (names.length) r.receives = uniq(r.receives || [], names); }
    if (Array.isArray(f.mock_results)) { const t = buildTrace(f); if (t.length) cur(f.from).trace = t; }
  });
  rt.forEach((r, id) => { const n = byId.get(id); if (n) n.runtime = r; });
}