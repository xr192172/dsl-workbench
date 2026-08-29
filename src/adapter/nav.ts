/* ============================================================
   nav —— 胶水层：把后端「四层下钻导航」数据归一化为 IR
   数据来源（design-canvas 后端）：
   · overview       → L1 软件介绍（summary.one_liner/brief）
   · mind-map-teach → 功能 → 实现路径（steps）→ 涉及文件

   归一化目标（严格四层，符合产品需求）：
   · L1 软件介绍视图：根层只有介绍卡「这是什么软件」（点下钻进入功能介绍）
   · L2 功能介绍视图：所有功能卡片（点功能下钻到它的实现路径）
   · L3 实现路径视图：该功能下所有步骤的平铺序列（步骤卡，可再下钻）
   · L4 文件视图：某步骤涉及的源码文件（叶子，无再下钻）
   复用现有 IR 渲染 + drill 下钻 + 面包屑，前端渲染管线零改动。
   ============================================================ */
import type { IRProject, IRView, IRNode, IRPanel, IRIssue, IREdge } from '../ir/types';
import type { NavOverview, NavNode, NavStep, NavGap, NavFlowEdge, NavCrossEdge, NavPin } from '../data/api';

/* —— 布局常量 —— */
const CARD_W = 240;
const CARD_H = 92;
const GX = 28;
const GY = 32;
const STEP_W = 520;
const STEP_H = 108;

/** 取文件名（去掉路径），用于文件卡标题 */
function basename(p: string): string {
  const seg = p.split(/[\\/]/);
  return seg[seg.length - 1] || p;
}

/** 面板构建：badge 文案按 kind 翻译成中文 */
const KIND_ZH: Record<string, string> = {
  capability: '能力', feature: '功能', stepgroup: '步骤组', step: '步骤', file: '文件',
};
function badgeText(kind: string): string {
  return KIND_ZH[kind] || '模块';
}

/* ============================================================ */
/* 节点构建                                                      */
/* ============================================================ */
function introPanel(ov: NavOverview): IRPanel {
  return {
    badge: { text: '软件介绍', cls: 'dslw-badge-info' },
    title: ov.title || ov.feature,
    subtitle: ov.summary?.one_liner || '',
    statusText: '这是什么软件',
    explain: {
      what: ov.summary?.brief || '',
      why: '一句话 + 两行简介回答「这是什么软件、大概由哪几块组成、用来干嘛」。',
    },
    issues: [],
    params: [],
  };
}

function featurePanel(n: NavNode): IRPanel {
  const sub = n.children?.length
    ? `${n.children.length} 个功能/子模块 · ${n.meta?.files ?? '?'} 文件`
    : `${n.meta?.files ?? '?'} 文件`;
  return {
    badge: { text: badgeText(n.kind), cls: 'dslw-badge-info' },
    title: n.label,
    subtitle: n.description || sub,
    statusText: n.kind === 'capability' ? '这个项目能干嘛' : '点开看实现路径',
    explain: n.description
      ? { what: n.description, why: '点下钻按钮查看该功能的实现路径（一步步怎么跑起来）。' }
      : undefined,
    issues: [],
    params: [],
  };
}

const GAP_ZH: Record<string, string> = {
  in_missing: '无入边', out_missing: '无出边', in_no_source: '入边无源', out_no_consumer: '出边悬空',
};

function stepPanel(s: NavStep, featureLabel: string, gaps: NavGap[] = []): IRPanel {
  const ins = pinNames(s.inputs);
  const outs = pinNames(s.outputs);
  const noPins = ins.length === 0 && outs.length === 0;
  const gapIssues: IRIssue[] = gaps.map((g, i) => ({
    id: `flow_gap_${i}_${s.title}_${g.kind}`,
    tag: '管线缺口',
    tagCls: 'dslw-tag-warn',
    title: `${GAP_ZH[g.kind] || g.kind}${g.data ? `「${g.data}」` : ''}`,
    desc: g.msg,
    severe: true,
  }));
  return {
    badge: { text: '步骤', cls: 'dslw-badge-gray' },
    title: s.title,
    subtitle: featureLabel,
    statusText: '实现路径的一步',
    explain: s.detail ? { what: s.detail, why: '这步发生什么、数据从哪来到哪去。再下钻可看这步涉及的源码文件。' } : undefined,
    issues: [
      ...gapIssues,
      ...(noPins
        ? [{
            id: `pin_none_${s.title}`,
            tag: '数据形态',
            tagCls: 'dslw-tag-info',
            title: '未投影出/入边',
            desc: '该步骤涉及文件没有可投影的契约签名（或文件为空壳），无法判断这步「吃什么、吐什么」，因此不参与类型匹配的数据流推导；步骤顺序仍以顺序承接边展示。',
          }]
        : []),
    ],
    params: [],
    io: ins.length || outs.length ? { input: ins.join('、'), output: outs.join('、') } : undefined,
    code: (s.involves || []).map((p, i) => ({
      id: `inv_${i}_${p}`,
      path: p,
      responsibility: '该步骤涉及的源码文件',
      apis: [],
      deps: [],
    })),
  };
}

function filePanel(label: string, path: string, desc: string): IRPanel {
  return {
    badge: { text: '文件', cls: 'dslw-badge-gray' },
    title: label,
    subtitle: desc || path,
    statusText: '实现这一步的文件',
    explain: { what: desc || '该文件参与了这个步骤的实现。', why: '文件来自 teach 导图的 involves（契约投影，非编造）。' },
    issues: [],
    params: [],
  };
}

/* ============================================================ */
/* L4 文件视图（叶子）：某步骤的涉及文件                          */
/* ============================================================ */
/** 路径 → 文件节点 id（与 import_project 一致：file_ + 路径把非 [a-zA-Z0-9_-] 替换为 _） */
function pathToFileId(p: string): string {
  return 'file_' + p.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function fileViewOf(step: NavStep, host: string, fileEdges: NavFlowEdge[] = [], imports: { from: string; to: string; label: string }[] = []): IRView | undefined {
  const paths = step.involves || [];
  if (paths.length === 0) return undefined;
  // 逐文件针脚（契约投影单文件「吃什么/吐什么」）→ 文件卡渲染出/入边标签
  const pinByPath = new Map<string, { inputs?: NavPin[]; outputs?: NavPin[] }>();
  for (const fp of step.filePins ?? []) pinByPath.set(fp.path, fp);
  const nodes: IRNode[] = paths.map((p, i) => {
    const label = basename(p);
    const fp = pinByPath.get(p);
    const n: IRNode = {
      id: `nav:${host}:f${i}:${p}`,
      label,
      role: 'file',
      type: 'file',
      layer: 'main',
      status: 'ok',
      statusText: '源码文件',
      x: 0, y: 0, w: CARD_W, h: 72,
      hasPos: false,
      pins: { in: pinNames(fp?.inputs), out: pinNames(fp?.outputs) },
      file: p,
      panel: filePanel(label, p, ''),
    };
    return n;
  });
  const cols = Math.max(1, Math.min(4, nodes.length));
  const w = cols * (CARD_W + GX) + GX * 2;
  const h = Math.ceil(nodes.length / cols) * (72 + GY) + GY * 2 + 40;
  nodes.forEach((n, i) => {
    n.x = GX + (i % cols) * (CARD_W + GX);
    n.y = GY + Math.floor(i / cols) * (72 + GY);
    n.hasPos = true;
  });
  // 文件级数据流边（后端按唯一产出者保守推导）：仅保留两端都在本视图的文件连线，供选中高亮上游/下游
  const nodeIdOf = new Map<string, string>(paths.map((p, i) => [p, `nav:${host}:f${i}:${p}`]));
  const edges: IREdge[] = fileEdges.map((e, i): IREdge | null => {
    const from = nodeIdOf.get(e.from), to = nodeIdOf.get(e.to);
    if (!from || !to || from === to) return null;
    return { id: `nav:${host}:file${i}:${e.data}`, from, to, label: e.data, kind: 'flow' };
  }).filter((e): e is IREdge => e !== null);
  // import 边（设计图真实 file→file 流转链）：把该步骤涉及文件之间的 import 关系补成轻量边，
  // 让 L4 文件视图不再「全是孤立文件」——import 是代码事实（谁引入谁），不是编造的数据流。
  if (imports.length) {
    const idToNode = new Map<string, string>();
    for (const p of paths) idToNode.set(pathToFileId(p), nodeIdOf.get(p)!);
    const seen = new Set(edges.map((e) => `${e.from}>${e.to}`));
    imports.forEach((e, i) => {
      const from = idToNode.get(e.from), to = idToNode.get(e.to);
      if (!from || !to || from === to) return;
      const key = `${from}>${to}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ id: `nav:${host}:imp${i}`, from, to, label: '引入', kind: 'flow', light: true });
    });
  }
  // 同涉顺序边（展示层，非数据流）：把该步骤的涉及文件按 involves 顺序串成链——
  // 单步内的文件多是并行工作的独立模块，彼此不一定有 import/类型流，但都「共同实现这一步」；
  // 画上轻量「同涉」边让文件视图成组、不再孤立（与 L3 的顺序承接边同款语言）。
  // 真数据边（import / 类型流）仍优先，不重复覆盖。
  const hasEdge = (a: number, b: number) =>
    edges.some((e) => e.from === nodes[a].id && e.to === nodes[b].id);
  for (let i = 0; i + 1 < paths.length; i++) {
    if (hasEdge(i, i + 1)) continue;
    edges.push({
      id: `nav:${host}:co${i}`,
      from: nodes[i].id,
      to: nodes[i + 1].id,
      label: '同涉',
      kind: 'flow',
      light: true,
    });
  }
  // L4 文件视图：默认不画连线（免连线设计回归）——文件间关系靠选中节点时的
  // 上下游颜色高亮表达（上游蓝 / 下游红），edges 数据保留供高亮计算，不渲染成线。
  // 视觉上也避免「多条边挤在同一方框左侧进出」的杂乱。
  return { id: `nav:${host}:files`, label: '涉及文件', width: w, height: h, layout: 'grid', nodes, edges, tint: '#3b82f6', showEdges: false };
}

/* ============================================================ */
/* L3 实现路径视图：某功能下的 steps 平铺序列（每步可下钻文件）    */
/* ============================================================ */
/** 针脚 → 数据形态名列表（出边/入边标签用） */
function pinNames(pins?: { n: string }[]): string[] {
  return (pins ?? []).map((p) => p.n).filter(Boolean);
}

function collectStepsOf(feature: NavNode): NavStep[] {
  // 优先取 stepgroup 下的步骤：其 step 节点 meta 携带契约投影的出边/入边针脚
  //（feature 顶层 steps 是精简版，不带 inputs/outputs，走了那条路会丢掉数据形态）
  const sg = (feature.children ?? []).find((c) => c.kind === 'stepgroup');
  if (sg) {
    const steps: NavStep[] = (sg.children ?? [])
      .filter((c) => c.kind === 'step')
      .map((c) => ({
        title: c.label,
        detail: c.description || '',
        involves: c.meta?.involves,
        inputs: c.meta?.inputs,
        outputs: c.meta?.outputs,
        filePins: c.meta?.filePins,
      }));
    if (steps.length) return steps;
  }
  if (feature.steps && feature.steps.length > 0) return feature.steps;
  return [];
}

/** 收集 stepgroup 的二期数据流推导结果：管线缺口 + 跨步连线 + 文件级连线（后端按数据名保守推导，非编造） */
function collectStepFlow(feature: NavNode): { gaps: NavGap[]; flowEdges: NavFlowEdge[]; fileEdges: NavFlowEdge[] } {
  const sg = (feature.children ?? []).find((c) => c.kind === 'stepgroup');
  return { gaps: sg?.meta?.gaps ?? [], flowEdges: sg?.meta?.flowEdges ?? [], fileEdges: sg?.meta?.fileEdges ?? [] };
}

/** 由 flowEdges 的步骤 id（如 f3:2）取步骤顺序号 */
function seqOf(id: string): number {
  const n = Number(String(id).split(':').pop());
  return Number.isFinite(n) ? n : -1;
}

function stepsViewOf(feature: NavNode, index: number, imports: { from: string; to: string; label: string }[] = []): IRView {
  const host = `t${index}_${feature.id}`;
  const steps = collectStepsOf(feature);
  const { gaps, flowEdges, fileEdges } = collectStepFlow(feature);
  // 缺口按步骤顺序号分组，映射到对应步骤卡
  const gapsBySeq = new Map<number, NavGap[]>();
  for (const g of gaps) {
    const seq = g.seq ?? seqOf(g.step ?? '');
    if (seq < 0) continue;
    if (!gapsBySeq.has(seq)) gapsBySeq.set(seq, []);
    gapsBySeq.get(seq)!.push(g);
  }
  const nodes: IRNode[] = steps.map((s, seq) => {
    const id = `nav:${host}:s${seq}`;
    const files = fileViewOf(s, `${host}:s${seq}`, fileEdges, imports);
    const nodeGaps = gapsBySeq.get(seq) ?? [];
    return {
      id,
      label: s.title,
      role: 'step',
      type: 'step',
      layer: 'main',
      status: nodeGaps.length ? 'warn' : 'info',
      statusText: files ? `${(files.nodes || []).length} 个文件 · 可下钻` : '实现步骤',
      x: 0, y: 0, w: STEP_W, h: STEP_H,
      hasPos: false,
      // 出边/入边针脚：L3 步骤卡直接渲染「吃什么/吐什么」（数据在 teach 导图已有，一期仅做可见化）
      pins: { in: pinNames(s.inputs), out: pinNames(s.outputs) },
      // 管线缺口（二期）：这步入/出无法在本功能闭环 → 疑漏一步，卡上打警示角标
      gaps: nodeGaps.map((g) => ({ kind: g.kind, data: g.data, msg: g.msg })),
      children: files,
      panel: stepPanel(s, feature.label, nodeGaps),
    };
  });
  // 跨步连线（二期）：输出身份 == 后续步骤输入身份 → 画真连线（后端唯一产出者 + 共享文件推导）
  const edges: IREdge[] = flowEdges.map((e, i): IREdge | null => {
    const fromSeq = seqOf(e.from);
    const toSeq = seqOf(e.to);
    if (fromSeq < 0 || toSeq < 0 || fromSeq >= nodes.length || toSeq >= nodes.length) return null;
    return {
      id: `nav:${host}:flow${i}`,
      from: `nav:${host}:s${fromSeq}`,
      to: `nav:${host}:s${toSeq}`,
      label: e.data,
      kind: 'flow',
    };
  }).filter((e): e is IREdge => e !== null);
  // 顺序承接边（展示层，非数据流）：相邻两步之间没有数据边时补一条轻量「顺序」边——
  // 实现路径的步骤顺序是事实（第 i 步在第 i+1 步之前），画上它让管线读起来连续、
  // 不再「全是孤立节点」；真数据边（带数据名标签）仍然优先，不重复覆盖。
  const hasEdge = (a: number, b: number) =>
    edges.some((e) => e.from === `nav:${host}:s${a}` && e.to === `nav:${host}:s${b}`);
  for (let i = 0; i + 1 < nodes.length; i++) {
    if (hasEdge(i, i + 1)) continue;
    edges.push({
      id: `nav:${host}:seq${i}`,
      from: `nav:${host}:s${i}`,
      to: `nav:${host}:s${i + 1}`,
      label: '顺序承接',
      kind: 'flow',
      light: true,
    });
  }
  const w = STEP_W + GX * 2;
  const h = nodes.length * (STEP_H + GY) + GY * 2 + 60;
  nodes.forEach((n, i) => {
    n.x = GX;
    n.y = GY + i * (STEP_H + GY);
    n.hasPos = true;
  });
  return {
    id: `nav:${host}:steps`,
    label: `实现路径 · ${feature.label}`,
    width: w, height: h, layout: 'flow', nodes, edges, tint: '#6366f1',
    // 免连线设计的例外：实现路径是流水线，默认画出数据流边 + 顺序承接边，一眼看清管线
    showEdges: true,
  };
}

/** 功能无实现路径时的降级视图：展示其子节点（功能树）或一句说明 */
function featureFallbackView(feature: NavNode, index: number): IRView {
  const host = `t${index}_${feature.id}`;
  const kids = feature.children ?? [];
  if (kids.length === 0) {
    const n: IRNode = {
      id: `nav:${host}:none`,
      label: '暂无实现路径',
      role: 'feature',
      type: 'note',
      layer: 'main',
      status: 'gray',
      statusText: '该功能未生成 teach 实现路径',
      x: GX, y: GY, w: 320, h: 80,
      hasPos: true,
    };
    return { id: `nav:${host}:noneview`, label: feature.label, width: 376, height: 160, layout: 'grid', nodes: [n], edges: [], tint: '#22c55e' };
  }
  const nodes: IRNode[] = kids.map((k, i) => ({
    id: `nav:${host}:c${i}:${k.id}`,
    label: k.label,
    role: k.kind === 'file' ? 'file' : 'feature',
    type: k.kind,
    layer: 'main',
    status: 'info',
    statusText: k.children?.length ? `${k.children.length} 个子项` : '叶子',
    x: 0, y: 0, w: CARD_W, h: CARD_H,
    hasPos: false,
    panel: featurePanel(k),
  }));
  const cols = Math.max(1, Math.min(3, nodes.length));
  const w = cols * (CARD_W + GX) + GX * 2;
  const h = Math.ceil(nodes.length / cols) * (CARD_H + GY) + GY * 2 + 40;
  nodes.forEach((n, i) => {
    n.x = GX + (i % cols) * (CARD_W + GX);
    n.y = GY + Math.floor(i / cols) * (CARD_H + GY);
    n.hasPos = true;
  });
  return { id: `nav:${host}:children`, label: feature.label, width: w, height: h, layout: 'grid', nodes, edges: [], tint: '#22c55e' };
}

/* ============================================================ */
/* L2 功能介绍视图：所有功能卡片（点功能下钻到实现路径）          */
/* ============================================================ */
function featuresViewOf(top: NavNode[], title: string, crossEdges: NavCrossEdge[] = [], imports: { from: string; to: string; label: string }[] = []): IRView {
  const feats = top.filter((n) => n.kind === 'capability' || n.kind === 'feature' || (n.children?.length ?? 0) > 0);
  if (feats.length === 0) {
    const n: IRNode = {
      id: 'nav:feats:none',
      label: '暂无可下钻的功能',
      role: 'feature',
      type: 'note',
      layer: 'main',
      status: 'gray',
      statusText: `「${title}」的 teach 导图未生成或没有功能节点`,
      x: GX, y: GY, w: 400, h: 80,
      hasPos: true,
    };
    return { id: 'nav:features', label: '功能介绍', width: 456, height: 160, layout: 'grid', nodes: [n], edges: [], tint: '#3b82f6' };
  }
  const nodes: IRNode[] = feats.map((n, i) => {
    const steps = collectStepsOf(n);
    const hasSteps = steps.length > 0;
    return {
      id: `nav:feat:${i}:${n.id}`,
      label: n.label,
      role: 'feature',
      type: n.kind,
      layer: 'main',
      status: 'info',
      statusText: hasSteps ? `${steps.length} 个步骤 · 下钻看实现路径` : (n.children?.length ? `${n.children.length} 个子项` : '功能'),
      x: 0, y: 0, w: CARD_W, h: CARD_H,
      hasPos: false,
      children: hasSteps ? stepsViewOf(n, i, imports) : featureFallbackView(n, i),
      panel: featurePanel(n),
    };
  });
  // 跨功能数据流边（后端唯一产出者保守推导）：功能 id → 功能卡节点 id，供选中高亮上游/下游
  const nodeIdOf = new Map<string, string>(feats.map((n, i) => [n.id, `nav:feat:${i}:${n.id}`]));
  const edges: IREdge[] = crossEdges.map((e, i): IREdge | null => {
    const from = nodeIdOf.get(e.from), to = nodeIdOf.get(e.to);
    if (!from || !to || from === to) return null;
    return { id: `nav:cross${i}:${e.data}`, from, to, label: e.data, kind: 'cross' };
  }).filter((e): e is IREdge => e !== null);
  const cols = Math.max(1, Math.min(4, nodes.length));
  const w = Math.max(cols * (CARD_W + GX) + GX * 2, 520);
  const h = Math.ceil(nodes.length / cols) * (CARD_H + GY) + GY * 2 + 60;
  nodes.forEach((n, i) => {
    n.x = GX + (i % cols) * (CARD_W + GX);
    n.y = GY + Math.floor(i / cols) * (CARD_H + GY);
    n.hasPos = true;
  });
  return { id: 'nav:features', label: '功能介绍', width: w, height: h, layout: 'grid', nodes, edges, tint: '#3b82f6' };
}

/* ============================================================ */
/* L1 软件介绍视图（根层）：只有介绍卡，下钻进入功能介绍          */
/* ============================================================ */
function introRootView(ov: NavOverview, title: string, featuresView: IRView): IRView {
  const intro: IRNode = {
    id: 'nav:intro',
    label: title,
    role: 'intro',
    type: 'module',
    layer: 'main',
    status: 'info',
    statusText: `${featuresView.nodes.length - (featuresView.nodes[0]?.id === 'nav:feats:none' ? 1 : 0)} 个功能 · 下钻看有什么功能`,
    x: GX, y: GY, w: 520, h: 150,
    hasPos: true,
    children: featuresView,
    panel: introPanel(ov),
  };
  return { id: 'nav:root', label: title, width: 560, height: 210, layout: 'grid', nodes: [intro], edges: [], tint: '#3b82f6' };
}

/* ============================================================ */
/* 顶层入口：Overview + MindMap(teach) → IRProject               */
/* ============================================================ */
export function normalizeNav(ov: NavOverview, mm: NavNode | undefined, flows: { from: string; to: string; label: string }[] = []): IRProject {
  const top = mm?.children ?? [];
  const title = ov.title || ov.feature || '未命名软件';

  // L2 功能介绍视图（根节点携带后端推导的跨功能数据流边，供选中高亮上游/下游）
  const featuresView = featuresViewOf(top, title, mm?.meta?.crossEdges ?? [], flows);
  // L1 软件介绍视图（根层）
  const root = introRootView(ov, title, featuresView);

  return {
    id: `nav:${ov.feature || 'nav'}`,
    title,
    status: 'done',
    root,
    datasource: `四层导航 · ${ov.summary?.mode === 'llm' ? 'LLM 解读' : '规则骨架'}`,
  };
}
