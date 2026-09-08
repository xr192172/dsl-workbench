/* ============================================================
   api —— 胶水层：把 design-canvas 后端当作「纯数据引擎」，通过 HTTP 拉实时 DSL。
   · live 优先：启动时尝试从后端 /api/features + /api/feature-dsl 组装实时数据源
   · 失败回退：后端不可达 / 无 feature 时返回 null，由调用方回退到本地静态快照
   · 所有返回都给到 normalizeProject → IR，前端渲染管线完全复用、零改动
   ============================================================ */
import type { IRProject } from '../ir/types';
import { normalizeProject } from '../adapter/normalize';
import type { DataSource } from './sources';
import { assertApiContract } from './contract';

/** 后端 API 基址：默认设计-canvas serve:8123；可用 window.__DSLWB_API_BASE 覆盖 */
export const API_BASE: string =
  (typeof window !== 'undefined' && (window as any).__DSLWB_API_BASE) || 'http://127.0.0.1:8123';

export interface FeatureMeta {
  feature: string;
  title: string;
  source_root: string;
  /** 语义扫描的文件数 / 节点数（判断「真实项目 vs 测试夹具/空壳」的体量信号） */
  files: number;
  nodes: number;
  updated_at: string;
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(API_BASE + path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`design-canvas API ${res.status} ${res.statusText} ${path}`);
  const data = await res.json() as T;
  assertApiContract(path, data);
  return data;
}

/** GET /api/features：后端当前可用的 feature 列表 */
export async function listFeatures(): Promise<FeatureMeta[]> {
  const data = await api<{ features: Array<{ feature?: string; title?: string; source_root?: string; files?: number; nodes?: number; updated_at?: string }> }>('/api/features');
  return (data.features || []).map((f) => ({
    feature: f.feature || '',
    title: f.title || f.feature || '',
    source_root: f.source_root || '',
    files: f.files ?? 0,
    nodes: f.nodes ?? 0,
    updated_at: f.updated_at ?? '',
  }));
}

/**
 * 从 features 列表挑出「最该默认展示」的真实 feature：
 * 过滤掉无名/空壳条目（无 feature 名、0 文件），按文件数（再按节点数、再按更新时间）降序取最大者。
 * 体量是「真实项目 vs 测试夹具」的可靠信号 —— 如 death-source-fixture(3 文件) 永远压不过
 * design-canvas(200 文件)，避免被测试夹具按 mtime 排到前面而误当默认项目。
 */
export function pickBestFeature(metas: FeatureMeta[]): FeatureMeta | null {
  const valid = metas.filter((m) => m.feature !== '' && m.files > 0);
  if (!valid.length) return metas.find((m) => m.feature !== '') || null;
  return [...valid].sort((a, b) =>
    (b.files - a.files) || (b.nodes - a.nodes) || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''),
  )[0];
}

/** GET /api/feature-dsl?feature=：返回某 feature 完整 DSL（原始设计 DSL，喂 normalize） */
export async function getFeatureDsl(feature: string): Promise<unknown> {
  return api('/api/feature-dsl?feature=' + encodeURIComponent(feature));
}

/* ============================================================
   函数级大纲：GET /api/function-outline（把符号缓存汇聚成 目录→文件→函数 树，
   每函数带 calls/called_by/recursive）。只读派生，不写回任何存储。
   ============================================================ */
export interface FuncCallRef {
  fn_id: string;
  name: string;
  file: string;
  line: number;
  cross: boolean;
}
export interface FunctionOutlineFn {
  id: string;
  name: string;
  kind: string;
  qualified_name: string;
  signature?: string;
  file: string;
  dir: string;
  start_line: number;
  end_line: number;
  calls: FuncCallRef[];
  called_by: FuncCallRef[];
  recursive: boolean;
  /** 所属功能（DSL feature_tree 只读投影）：id + 名 */
  feature_id?: string;
  feature_name?: string;
  /** 文件职责聚合（SemanticFile.responsibility，展开函数卡用） */
  file_responsibility?: string;
  /** 函数上方语义化注释（源码 @fnhash 块或手写块提出来展示） */
  doc?: string;
}
export interface FunctionOutlineData {
  feature?: string;
  source_root?: string;
  db_file: string;
  generated_at: number;
  functions: FunctionOutlineFn[];
}
/** 目录清单（懒加载首屏：轻量，不含函数体） */
export interface FunctionDirList {
  feature?: string;
  dirs: Array<{ dir: string; files: number; fns: number }>;
}
/** GET /api/function-outline?feature=&project_dir=：目录清单（无 dir）或某目录函数（有 dir） */
export async function getFunctionOutline(feature: string, projectDir?: string | null, dir?: string): Promise<FunctionOutlineData | FunctionDirList> {
  const q = new URLSearchParams({ feature });
  if (projectDir) q.set('project_dir', projectDir);
  if (dir) q.set('dir', dir);
  return api('/api/function-outline?' + q.toString());
}

/* ============================================================
   功能线：GET /api/feature-line（每功能一条主链）+ POST /api/function-run（点位单步真实执行）
   功能线纯推导（只读）；点位运行复用 traceExecChain 真实执行单个函数，返回 入/出/状态。
   ============================================================ */
export interface FeatureLineNode {
  id: string;
  name: string;
  signature?: string;
  file: string;
  line: number;
  feature_name?: string;
  doc?: string;
}
export interface FeatureLine {
  feature: string;
  entry?: FeatureLineNode;
  chain: FeatureLineNode[];
  note?: string;
}
export interface FeatureLineOverviewItem {
  feature: string;
  entry: string;
  steps: number;
}
/** GET /api/feature-line：target 留空 → 全功能总览；给 target → 该功能主链（line） */
export async function getFeatureLine(feature: string, projectDir?: string | null, target?: string): Promise<{ ok: boolean; features?: FeatureLineOverviewItem[]; line?: FeatureLine }> {
  const q = new URLSearchParams({ feature });
  if (projectDir) q.set('project_dir', projectDir);
  if (target) q.set('target', target);
  return api('/api/feature-line?' + q.toString());
}
/** POST /api/function-run：按函数级 id（`相对路径/文件#Fn`）真实执行单个函数点位 */
export async function functionRun(feature: string, nodeId: string, input?: unknown, projectDir?: string | null): Promise<{
  steps: Array<{ node_id: string; func_name: string; status: 'ok' | 'unsupported' | 'error'; in_value: unknown; out_value: unknown; note?: string }>;
  entryParams: string[];
}> {
  const q = projectDir ? '?project_dir=' + encodeURIComponent(projectDir) : '';
  const res = await fetch(API_BASE + '/api/function-run' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ feature, node_id: nodeId, input_value: input === '' || input === undefined ? undefined : input }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* ignore */ }
    throw new Error(msg || `design-canvas function-run ${res.status} ${res.statusText}`);
  }
  return res.json();
}
/** 功能线整条链一次提交的步骤：id 为函数级 id（相对路径#函数名），file 为相对源码根路径 */
export interface ChainStepSpec { id: string; func: string; file: string; }
/** POST /api/chain-exec：整条链按 detail/函数级步骤逐个真实执行，上一步出参自动作为下一步入参 */
export async function chainExec(feature: string, steps: ChainStepSpec[], input?: unknown, projectDir?: string | null): Promise<TraceExecOut> {
  const q = projectDir ? '?project_dir=' + encodeURIComponent(projectDir) : '';
  const res = await fetch(API_BASE + '/api/chain-exec' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ feature, steps, input_value: input === '' || input === undefined ? undefined : input }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* ignore */ }
    throw new Error(msg || `design-canvas chain-exec ${res.status} ${res.statusText}`);
  }
  const d = await res.json() as TraceExecOut;
  return d;
}
/** GET /api/function-example：按函数签名生成示例入参（不执行），免得点位手工拼 JSON */
export async function getFunctionExample(feature: string, nodeId: string, projectDir?: string | null): Promise<{
  preview: string; example: Record<string, unknown>; params: Array<{ name: string; type?: string }>;
}> {
  const q = new URLSearchParams({ feature, node_id: nodeId });
  if (projectDir) q.set('project_dir', projectDir);
  return api('/api/function-example?' + q.toString());
}

/* ============================================================
   演示模式：POST /api/archify-demo（把编辑 IR 树交给数据处理层 → feature 级聚合 → 官方 HTML）
   只读派生：后端入口先经 adaptIRTree 把编辑 IR（IRView/IRNode 渲染形状）显式适配成
   ArchifyTreeNode 数据层契约形状（剥离渲染字段、只搬运投影原料），再 aggregateToProjView
   聚合，不写回编辑真源。
   ============================================================ */
export interface ArchifyTreeInput {
  id: string;
  label: string;
  role?: string;
  type?: string;
  sublabel?: string;
  tag?: string;
  file?: string;
  children?: { nodes?: ArchifyTreeInput[]; edges?: Array<{ id?: string; from: string; to: string; label?: string; kind?: string }> };
}
export interface ArchifyDemoItem {
  type: 'architecture' | 'workflow' | 'sequence' | 'dataflow' | 'lifecycle';
  delivered: boolean;
  htmlPath?: string;
  note?: string;
}
export interface ArchifyDemoResult {
  delivered: boolean;
  /** 5 种图类型各一张的交付清单 */
  manifest: ArchifyDemoItem[];
}
/** POST /api/archify-demo：把编辑 IR 树交给数据处理层，以 Archify 为内置能力一次产出
 *  5 类 showcase 图各一张（architecture/workflow/sequence/dataflow/lifecycle），后端在装配
 *  ARCHIFY_ROOT 时逐类型 validate+deliver HTML；feature 供后端回查项目 DSL 的文件 API 签名，
 *  推导免连线设计下隐藏的上下游依赖。型一律首稿=showcase，不排自造几何。 */
export async function renderArchifyDemo(
  ir: ArchifyTreeInput,
  opts?: { feature?: string | null },
): Promise<ArchifyDemoResult> {
  return apiPost<ArchifyDemoResult>('/api/archify-demo', {
    ir,
    ...(opts?.feature ? { feature: opts.feature } : {}),
  });
}

/* ============================================================
   四层下钻导航数据：软件介绍（overview）+ 科普导图（mind-map teach）
   overview   → L1 这是什么软件（summary）+ 功能树（mind_map）
   mind-map-teach → L3 实现路径（feature → stepgroup/step → 涉及文件）
   ============================================================ */

export interface NavSummary {
  one_liner: string;
  brief: string;
  mode: 'llm' | 'rule';
}

export interface NavPin {
  /** 数据形态人话名（如 文本 / 功能树 / rule） */
  n: string;
  /** 来源类型简写（如 string / RulePredicate / : boolean） */
  t: string;
}

export interface NavStep {
  title: string;
  detail: string;
  involves?: string[];
  /** 入边针脚：这步吃什么数据（契约投影自涉及文件 API 签名，非编造） */
  inputs?: NavPin[];
  /** 出边针脚：这步吐什么数据 */
  outputs?: NavPin[];
  /** 逐文件针脚（L4 文件视图用）：每个涉及文件各自「吃什么/吐什么」（单文件契约投影） */
  filePins?: { path: string; inputs?: NavPin[]; outputs?: NavPin[] }[];
}

export interface NavNode {
  id: string;
  label: string;
  description?: string;
  kind: string;
  meta?: {
    files?: number;
    involves?: string[];
    storyboard?: string;
    pending?: boolean;
    /** 步骤节点（kind=step）的出边/入边针脚（契约投影数据形态） */
    inputs?: NavPin[];
    outputs?: NavPin[];
    /** 逐文件针脚（kind=step 挂载，L4 文件视图用：每个涉及文件单独投影「吃什么/吐什么」） */
    filePins?: { path: string; inputs?: NavPin[]; outputs?: NavPin[] }[];
    /** 管线缺口（stepgroup 挂载，二期：后端按数据形态名保守推导的跨步骤断点 → 疑漏一步） */
    gaps?: NavGap[];
    /** 跨步骤数据流边（stepgroup 挂载，后端推导：输出身份 == 后续步骤输入身份才连） */
    flowEdges?: NavFlowEdge[];
    /** 文件级数据流边（stepgroup 挂载，L4 文件视图高亮用：功能内文件「产出→消费」，唯一产出者保守连线） */
    fileEdges?: NavFlowEdge[];
    /** 跨功能数据流边（根节点挂载，L2 功能介绍视图高亮用：唯一产出功能 → 消费功能） */
    crossEdges?: NavCrossEdge[];
  };
  steps?: NavStep[];
  children?: NavNode[];
}

/** 管线缺口：某步入/出无法在本功能内闭环 → 管线可能漏了一步 / 该步投影失败 */
export interface NavGap {
  /** 步骤节点 id（如 f3:2），也可用 seq 定位 */
  step?: string;
  /** 步骤顺序号（0 起） */
  seq?: number;
  kind: 'in_missing' | 'out_missing' | 'in_no_source' | 'out_no_consumer';
  /** 相关数据形态名（in_no_source / out_no_consumer 时） */
  data?: string;
  /** 人话说明（管线可能漏了什么） */
  msg: string;
}

/** 跨步骤数据流边：from → to 为步骤节点 id，data 为流转的数据形态名 */
export interface NavFlowEdge {
  from: string;
  to: string;
  data: string;
}

/** 跨功能数据流边（L2 功能介绍视图高亮用）：from → to 为功能节点 id，data 为流转的数据形态名 */
export interface NavCrossEdge {
  from: string;
  to: string;
  data: string;
}

export interface NavMindMap {
  feature: string;
  title?: string;
  mode: string;
  view?: string;
  root: NavNode;
  /** 文件流转链（设计图层手绘边，file id → file id，如 file_camera_a_ts → file_camera_b_ts）：L4 文件视图补 import 连线用 */
  flows?: { from: string; to: string; label: string }[];
  generated_at?: string;
  note?: string;
}

export interface NavOverview {
  feature: string;
  title: string;
  summary: NavSummary;
  mind_map?: NavMindMap;
  first_steps?: unknown[];
  generated_at?: string;
}

/** GET /api/overview?feature=：软件介绍（摘要 + 功能树 + 上手步骤） */
export async function getOverview(feature: string): Promise<NavOverview> {
  const d = await api<{ success: boolean } & NavOverview>('/api/overview?feature=' + encodeURIComponent(feature));
  return d as NavOverview;
}

/** GET /api/mind-map-teach?feature=：科普教学导图（功能 → 实现路径 steps → 涉及文件） */
export async function getMindMapTeach(feature: string): Promise<NavMindMap | null> {
  try {
    const d = await api<{ success: boolean; mind_map?: NavMindMap }>(
      '/api/mind-map-teach?feature=' + encodeURIComponent(feature),
    );
    return d.mind_map || null;
  } catch {
    return null; // teach 导图未生成时返回 null，由调用方决定是否降级
  }
}

/** GET /api/feature-meta?feature=：某 feature 元数据（source_root 供后续代码审批 project_dir 用） */
export async function getFeatureMeta(feature: string): Promise<FeatureMeta | null> {
  try {
    const d = await api<{ feature: string; title?: string; source_root?: string }>(
      '/api/feature-meta?feature=' + encodeURIComponent(feature),
    );
    return { feature: d.feature, title: d.title || d.feature, source_root: d.source_root || '', files: 0, nodes: 0, updated_at: '' };
  } catch {
    return null;
  }
}

export interface LiveResolve {
  source: DataSource;
  /** 该真实 feature 的代码根目录（source_root），供代码审批 / 沙盘回写按 project_dir 定位 */
  projectDir: string | null;
}

/**
 * 组装指定 feature 的「实时数据源」：拉完整 DSL → normalize 为 IR，
 * 并附带其代码根目录。失败（后端不可达 / feature 不存在）→ null。
 */
export async function resolveLiveSourceFor(feature: string): Promise<LiveResolve | null> {
  try {
    const raw = await getFeatureDsl(feature);
    const project = normalizeProject(raw as any) as IRProject;
    const meta = await getFeatureMeta(feature);
    return {
      source: {
        id: 'live:' + feature, label: `真实 · ${meta?.title || feature}`, project, isReal: true,
        rawDsl: raw, // 阶段 B · P0：实时数据源也要携带原始 DSL，加载时当场校验
      },
      projectDir: meta?.source_root || null,
    };
  } catch {
    return null;
  }
}

/**
 * 尝试从后端组装「实时数据源」。成功 → LiveResolve；后端不可达 / 无 feature → null。
 * 取排序第一的 feature 归一化为 IR 项目，作为默认实时项目，并附带其代码根目录。
 */
export async function resolveLiveSource(): Promise<LiveResolve | null> {
  try {
    const metas = await listFeatures();
    const top = pickBestFeature(metas);
    if (!top) return null;
    return resolveLiveSourceFor(top.feature);
  } catch {
    return null;
  }
}

/** POST /api/import：本地绝对路径导入（大项目免上传，服务端直接扫描，source_root=真实路径） */
export async function importProjectFromPath(
  sourceDir: string,
  feature?: string,
): Promise<{ success: boolean; feature: string; html: string; message: string }> {
  const res = await fetch(API_BASE + '/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ source_dir: sourceDir, feature }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `design-canvas import ${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<{ success: boolean; feature: string; html: string; message: string }>;
}

/** POST /api/import：浏览器目录上传导入新项目（服务端落盘 → importProject 建 DSL → renderDsl 注册产物） */
export async function importProjectFromFiles(
  files: { path: string; content: string }[],
  feature?: string,
): Promise<{ success: boolean; feature: string; html: string; message: string }> {
  const res = await fetch(API_BASE + '/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ files, feature }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `design-canvas import ${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<{ success: boolean; feature: string; html: string; message: string }>;
}

/* ============================================================
   代码审批（M2）：把 design-canvas 的变更提案仓接到面板「代码审批」页签
   ============================================================ */

export interface CodeChangeDiff {
  op?: string;
  path?: string;
  before: string;
  after: string;
}

export interface CodeChange {
  id: string;
  kind: 'rename_file' | 'edit_code' | 'dsl_rename' | 'split_plan' | 'dsl_intent';
  project_dir: string;
  label: string;
  summary: string[];
  diffs: CodeChangeDiff[];
  preview: string;
  status: 'pending' | 'executed' | 'rejected';
  submitted_at: string;
  result?: string;
  lastError?: string;
}

/** GET /api/code/workbench：列出某项目待审批/已审的代码变更 */
export async function listChanges(project_dir: string): Promise<CodeChange[]> {
  const data = await api<{ success: boolean; changes: CodeChange[] }>(
    '/api/code/workbench?project_dir=' + encodeURIComponent(project_dir),
  );
  return data.changes || [];
}

/** POST /api/code/propose：提交变更提案（干跑预览，落为 pending） */
export async function proposeChange(input: {
  kind: 'dsl_rename' | 'split_plan';
  project_dir: string;
  op: {
    feature?: string; oldName?: string; newName?: string; producer?: string;
    file?: string; suggested_name?: string; est_lines?: number;
  };
  submitter?: string;
}): Promise<{ success: boolean; change?: CodeChange; error?: string; duplicate?: boolean }> {
  const res = await fetch(API_BASE + '/api/code/propose', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    return { success: false, error: msg || `design-canvas propose ${res.status} ${res.statusText}` };
  }
  const d = await res.json() as { success: boolean; change?: CodeChange; duplicate?: boolean };
  return { success: !!d.success, change: d.change, duplicate: d.duplicate };
}

async function decide(action: 'approve' | 'reject', project_dir: string, id: string) {
  const res = await fetch(API_BASE + '/api/code/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ project_dir, id }),
  });
  if (!res.ok) throw new Error(`design-canvas API ${res.status} ${res.statusText}`);
  return res.json() as Promise<{ success: boolean; status?: string; result?: string; error?: string }>;
}

/** POST /api/code/approve：通过变更并真正写盘 */
export function approveChange(project_dir: string, id: string) {
  return decide('approve', project_dir, id);
}

/** POST /api/code/reject：驳回变更（不写盘） */
export function rejectChange(project_dir: string, id: string) {
  return decide('reject', project_dir, id);
}

/** POST /api/reveal-file：在系统文件管理器中定位 source_root 下的某个文件（体检报告路径点开用） */
export async function revealFile(source_root: string, path: string): Promise<string> {
  const d = await apiPost<{ success: boolean; revealed?: string; error?: string }>(
    '/api/reveal-file',
    { source_root, path },
  );
  return d.revealed || '';
}

/* ============================================================
   探针真回放：POST /api/trace-exec
   从宿主节点(文件节点)的真实 detail 函数链执行真实代码，返回逐步骤轨迹。
   · 前置：宿主节点下已派生 detail 子链(derive_detail_chain)，否则后端返回真实 400；
     前端不得伪造，须把后端原因透传给用户。
   · 结果：steps[] = [{node_id, func_name, status, in_value, out_value, note}]
     status ∈ ok / unsupported(未支持，附原因) / error(执行失败，附原因)
   ============================================================ */
export interface TraceStep {
  node_id: string;
  func_name: string;
  status: 'ok' | 'unsupported' | 'error';
  in_value: unknown;
  out_value: unknown;
  note?: string;
}

export interface TraceExecOut {
  steps: TraceStep[];
  /** 宿主链第一步函数的参数名：无参 / 多参，供面板按名提示 */
  entryParams: string[];
}

export async function traceExec(
  feature: string,
  nodeId: string,
  inputValue?: unknown,
): Promise<TraceExecOut> {
  // 未填入参时不下发 {} —— 真实执行引擎据实处理，trace 的 in_value 不再空壳成 {}
  const payload: Record<string, unknown> = { feature, node_id: nodeId };
  if (inputValue !== undefined && inputValue !== null && inputValue !== '') payload.input_value = inputValue;
  const res = await fetch(API_BASE + '/api/trace-exec', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `design-canvas trace-exec ${res.status} ${res.statusText}`);
  }
  const d = await res.json() as { success?: boolean; steps?: TraceStep[]; entryParams?: string[] };
  return { steps: d.steps || [], entryParams: d.entryParams || [] };
}

/* ============================================================
   小网关（LLM 供应商池）：AI 重新生成的前置能力探测 + 真实调用
   · GET /api/gateway/status：是否已配置可用 LLM（未配置 → 前端禁用 AI 功能并明示）
   · POST /v1/chat/completions：OpenAI 兼容聊天，走 Key 池调度
   ============================================================ */

export interface GatewayStatus {
  configured: boolean;
  provider_count: number;
  providers: Array<{ id: string; name: string; enabled: boolean; key_count: number }>;
}

/** GET /api/gateway/status：是否有可用的 LLM 供应商（未配置 → AI 功能禁用，不伪造） */
export async function gatewayStatus(): Promise<GatewayStatus> {
  const d = await api<GatewayStatus>('/api/gateway/status');
  return d;
}

/** POST /v1/chat/completions：调网关 LLM（OpenAI 兼容），返回助手文本；失败抛错由调用方提示 */
export async function chatCompletion(
  system: string,
  user: string,
): Promise<string> {
  const res = await fetch(API_BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      model: 'auto',
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.4,
    }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: { message?: string } }).error?.message || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `gateway chat ${res.status} ${res.statusText}`);
  }
  const d = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  const text = d.choices?.[0]?.message?.content?.trim() || '';
  if (!text) throw new Error('LLM 返回为空');
  return text;
}

/* ============================================================
   批注通道（「提交你的看法」→ 真实批注）：POST /api/canvas-notes
   · 发送体用 canvas_notes，与后端契约对齐（避免误存空数组）
   · 无后端时抛错，由调用方明示「反馈通道停用」，绝不假装 AI 处理
   ============================================================ */

export interface CanvasNote {
  id: string;
  type: string;
  text: string;
  anchor?: { nodeId: string; ox: number; oy: number };
  status: 'open' | 'done' | 'rejected';
  created: string;
  source: string;
}

/** POST /api/canvas-notes：保存一条真实批注；失败抛错（调用方据此提示失败原因/通道停用） */
export async function saveCanvasNote(feature: string, note: CanvasNote): Promise<void> {
  const res = await fetch(API_BASE + '/api/canvas-notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ feature, canvas_notes: [note] }),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `design-canvas canvas-notes ${res.status} ${res.statusText}`);
  }
  const d = await res.json() as { success?: boolean };
  if (!d.success) throw new Error('批注保存未成功');
}

/* ============================================================
   代码体检（前端「代码体检」视图的数据通道）：POST /api/monolith + /api/arch-layer
   · 都是只读分析（不落盘、不改代码）：巨石体检按行数分档 + 内聚降级；架构分层含层间违规
   · 失败抛错，由视图层明示原因，绝不伪造体检结果
   ============================================================ */

async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(API_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json() as { error?: string }).error || ''; } catch { /* 忽略 */ }
    throw new Error(msg || `design-canvas API ${res.status} ${res.statusText} ${path}`);
  }
  const data = await res.json() as T;
  assertApiContract(path, data);
  return data;
}

/** 巨石体检的单文件报告（/api/monolith reports[] 项） */
export interface MonolithFileReport {
  path: string;
  lines: number;
  status: 'ok' | 'warning' | 'critical' | 'cohesive';
  decl_count: number;
  communities: Array<{ suggested_name: string; decls: string[]; signatures: string[]; est_lines: number; internal_refs: number }>;
  suggestion: string;
}

/** POST /api/monolith：全项目巨石体检（feature 模式，只读） */
export async function checkMonolith(feature: string, warn_lines: number, crit_lines: number): Promise<{
  total_files: number;
  oversized: number;
  reports: MonolithFileReport[];
  /** 「大而内聚」文件数（体积大但引用内聚，后端未标红、不进 reports；从 message 解析） */
  cohesive: number;
}> {
  const d = await apiPost<{ success: boolean; total_files: number; oversized: number; reports: MonolithFileReport[]; message?: string }>(
    '/api/monolith',
    { feature, warn_lines, crit_lines, flag_cohesive: true },
  );
  const m = /另\s*(\d+)\s*个「大而内聚」未标红/.exec(d.message || '');
  return {
    total_files: d.total_files,
    oversized: d.oversized,
    reports: d.reports || [],
    cohesive: m ? Number(m[1]) : 0,
  };
}

/** 层间依赖违规（/api/arch-layer violations[] 项） */
export interface LayerViolation {
  from_file: string;
  from_layer: string;
  to_file: string;
  to_layer: string;
  via: string;
}

/** 层间引用矩阵行（from → to 的 import 边计数，不含同层） */
export interface LayerMatrixRow {
  from: string;
  to: string;
  count: number;
}

/** 架构分层结果（/api/arch-layer，含层清单/违规/矩阵/局限） */
export interface ArchLayerResult {
  feature: string;
  total_files: number;
  classified: number;
  layers: Array<{ id: string; name: string; description: string; color?: string; count?: number }>;
  violations: LayerViolation[];
  layer_matrix: LayerMatrixRow[];
  limitations: string[];
  message: string;
}

/** POST /api/arch-layer：架构分层 + 层间违规检测（只读） */
export async function checkArchLayer(feature: string): Promise<ArchLayerResult> {
  const d = await apiPost<{ success: boolean } & ArchLayerResult>('/api/arch-layer', { feature, check_violations: true });
  return {
    feature: d.feature,
    total_files: d.total_files,
    classified: d.classified,
    layers: d.layers || [],
    violations: d.violations || [],
    layer_matrix: d.layer_matrix || [],
    limitations: d.limitations || [],
    message: d.message || '',
  };
}