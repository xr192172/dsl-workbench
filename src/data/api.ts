/* ============================================================
   api —— 胶水层：把 design-canvas 后端当作「纯数据引擎」，通过 HTTP 拉实时 DSL。
   · live 优先：启动时尝试从后端 /api/features + /api/feature-dsl 组装实时数据源
   · 失败回退：后端不可达 / 无 feature 时返回 null，由调用方回退到本地静态快照
   · 所有返回都给到 normalizeProject → IR，前端渲染管线完全复用、零改动
   ============================================================ */
import type { IRProject } from '../ir/types';
import { normalizeProject } from '../adapter/normalize';
import type { DataSource } from './sources';

/** 后端 API 基址：默认设计-canvas serve:8123；可用 window.__DSLWB_API_BASE 覆盖 */
export const API_BASE: string =
  (typeof window !== 'undefined' && (window as any).__DSLWB_API_BASE) || 'http://127.0.0.1:8123';

export interface FeatureMeta {
  feature: string;
  title: string;
  source_root: string;
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(API_BASE + path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`design-canvas API ${res.status} ${res.statusText} ${path}`);
  return res.json() as Promise<T>;
}

/** GET /api/features：后端当前可用的 feature 列表 */
export async function listFeatures(): Promise<FeatureMeta[]> {
  const data = await api<{ features: Array<{ feature: string; title?: string; source_root?: string }> }>('/api/features');
  return (data.features || []).map((f) => ({
    feature: f.feature,
    title: f.title || f.feature,
    source_root: f.source_root || '',
  }));
}

/** GET /api/feature-dsl?feature=：返回某 feature 完整 DSL（原始设计 DSL，喂 normalize） */
export async function getFeatureDsl(feature: string): Promise<unknown> {
  return api('/api/feature-dsl?feature=' + encodeURIComponent(feature));
}

/** GET /api/feature-meta?feature=：某 feature 元数据（source_root 供后续代码审批 project_dir 用） */
export async function getFeatureMeta(feature: string): Promise<FeatureMeta | null> {
  try {
    const d = await api<{ feature: string; title?: string; source_root?: string }>(
      '/api/feature-meta?feature=' + encodeURIComponent(feature),
    );
    return { feature: d.feature, title: d.title || d.feature, source_root: d.source_root || '' };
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
 * 尝试从后端组装「实时数据源」。成功 → LiveResolve；后端不可达 / 无 feature → null。
 * 取排序第一的 feature 归一化为 IR 项目，作为默认实时项目，并附带其代码根目录。
 */
export async function resolveLiveSource(): Promise<LiveResolve | null> {
  try {
    const metas = await listFeatures();
    if (!metas.length) return null;
    const top = metas[0];
    const raw = await getFeatureDsl(top.feature);
    const project = normalizeProject(raw as any) as IRProject;
    const meta = await getFeatureMeta(top.feature);
    return {
      source: {
        id: 'live:' + top.feature, label: `真实 · ${top.title || top.feature}`, project, isReal: true,
        rawDsl: raw, // 阶段 B · P0：实时数据源也要携带原始 DSL，加载时当场校验
      },
      projectDir: meta?.source_root || null,
    };
  } catch {
    return null;
  }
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
  kind: 'rename_file' | 'edit_code' | 'dsl_rename';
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
  kind: 'dsl_rename';
  project_dir: string;
  op: { feature: string; oldName: string; newName: string; producer?: string };
  submitter?: string;
}): Promise<{ success: boolean; change?: CodeChange; error?: string }> {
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
  const d = await res.json() as { success: boolean; change?: CodeChange };
  return { success: !!d.success, change: d.change };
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