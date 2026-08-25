/* ============================================================
   contract —— 运行时契约（埋点自动回写 · 活文档层）
   · 契约层：只管数据形态与合并逻辑，不碰 DOM / 状态
   · 单向投影：normalize 的静态 runtime（基线） + 探针观测（回写）→ 契约台账
   · 绝不改写原始 DSL / 代码（呼应「camera 只报告、不自动改」）：
     观测到的真实运行时只沉淀进这张台账，聚合成每张卡的"实时跑什么"
   ============================================================ */
import type { IRNode, IRView } from './ir/types';
import type { Probe } from './probe';

export type LearnSource = 'static' | 'user' | 'llm';

export interface ContractEvent {
  outcome: 'ok' | 'error' | 'panic';
  label?: string;
  errorCode?: string;
  severity?: 'expected' | 'unexpected';
}

/** 每张功能卡的运行时契约：入/出数据名 + 观测到的轨迹（含异常） + 回写证据 */
export interface ContractEntry {
  nodeId: string;
  label: string;
  api?: string;                 // 该卡暴露的运行接口（Compose / Format …）
  input: string[];              // 入数据名
  output: string[];             // 出数据名
  events: ContractEvent[];      // 累计算法：trace/观测轨迹（按 outcome+code+label 去重）
  learnedBy: LearnSource;       // 最近一次回写来源：static=静态基线 / user / llm
  evidence: number;             // 回写证据次数（探针观测累加，静态=0）
  updatedAt: number;
  updatedAtStr: string;
}

function walkNodes(v: IRView, cb: (n: IRNode) => void): void {
  v.nodes.forEach((n) => {
    cb(n);
    if (n.children) walkNodes(n.children, cb);
  });
}
const uniq = (a: string[]): string[] => Array.from(new Set(a));

function hasSignal(rt: { api?: string; receives?: string[]; emits?: string[]; trace?: unknown[] }): boolean {
  return !!(rt.api || rt.receives?.length || rt.emits?.length || rt.trace?.length);
}

/** 静态基线：从 normalize 提炼的运行时（DSL animations_v2.flows）建台账 */
export function buildContract(root: IRView): ContractEntry[] {
  const out: ContractEntry[] = [];
  walkNodes(root, (n) => {
    const rt = n.runtime;
    if (!rt || !hasSignal(rt)) return;
    out.push({
      nodeId: n.id, label: n.label,
      api: rt.api,
      input: rt.receives || [],
      output: rt.emits || [],
      events: (rt.trace || []).map((t) => ({
        outcome: t.outcome, label: t.label, errorCode: t.errorCode, severity: t.severity,
      })),
      learnedBy: 'static', evidence: 0, updatedAt: 0, updatedAtStr: '',
    });
  });
  return out;
}

function mergeEvent(events: ContractEvent[], ev: ContractEvent): ContractEvent[] {
  const key = `${ev.outcome}|${ev.errorCode || ''}|${ev.label || ''}`;
  return events.some((x) => `${x.outcome}|${x.errorCode || ''}|${x.label || ''}` === key)
    ? events
    : [...events, ev];
}

/** 两版本契约的差异行：只对有变化的节点产出，供版本历史对比 */
export interface ContractDiff {
  nodeId: string;
  label: string;
  inputAdd: string[];   // 本版新增入数据名
  inputRem: string[];   // 本版流失入数据名
  outputAdd: string[];
  outputRem: string[];
  apiFrom?: string;
  apiTo?: string;
  bugBefore: boolean;   // 前一版是否疑 bug
  bugNow: boolean;      // 本版是否疑 bug
  addedBugCodes: string[]; // 本版新增的异常轨迹（errorCode/panic）
  evidenceBefore: number;
  evidenceAfter: number;
}
export function diffContract(before: ContractEntry[], after: ContractEntry[]): ContractDiff[] {
  const A = new Map(before.map((e) => [e.nodeId, e]));
  const B = new Map(after.map((e) => [e.nodeId, e]));
  const ids = new Set<string>([...A.keys(), ...B.keys()]);
  const rows: ContractDiff[] = [];
  const set = (arr?: string[]) => new Set(arr || []);
  const inA = (id: string, n: string) => set(A.get(id)?.input).has(n);
  for (const id of ids) {
    const a = A.get(id), b = B.get(id);
    const inputAdd = (b?.input || []).filter((n) => !inA(id, n));
    const inputRem = (a?.input || []).filter((n) => !set(b?.input).has(n));
    const outputAdd = (b?.output || []).filter((n) => !set(a?.output).has(n));
    const outputRem = (a?.output || []).filter((n) => !set(b?.output).has(n));
    const bugBefore = !!a && a.events.some((e) => e.severity === 'unexpected');
    const bugNow = !!b && b.events.some((e) => e.severity === 'unexpected');
    const addedBugCodes = (b?.events || [])
      .filter((e) => e.severity === 'unexpected'
        && !(a?.events || []).some((x) => x.outcome === e.outcome && x.errorCode === e.errorCode && x.label === e.label))
      .map((e) => e.outcome === 'panic' ? 'panic' : (e.errorCode || e.outcome));
    const evidenceBefore = a?.evidence || 0, evidenceAfter = b?.evidence || 0;
    const apiChanged = (a?.api || '') !== (b?.api || '');
    if (!a || !b || inputAdd.length || inputRem.length || outputAdd.length || outputRem.length
      || apiChanged || bugBefore !== bugNow || addedBugCodes.length || evidenceBefore !== evidenceAfter) {
      rows.push({
        nodeId: id, label: (b?.label || a!.label),
        inputAdd, inputRem, outputAdd, outputRem,
        apiFrom: a?.api, apiTo: b?.api, bugBefore, bugNow,
        addedBugCodes, evidenceBefore, evidenceAfter,
      });
    }
  }
  return rows;
}
export function applyProbeObservation(
  entries: ContractEntry[],
  probe: Probe,
  input: string[],
  output: string[],
  ev?: ContractEvent,
  now = Date.now(),
): ContractEntry | undefined {
  if (!input.length && !output.length && !ev && !probe.nodeLabel) return undefined;
  let e = entries.find((x) => x.nodeId === probe.nodeId);
  if (!e) {
    e = {
      nodeId: probe.nodeId, label: probe.nodeLabel,
      input: [], output: [], events: [], learnedBy: 'static', evidence: 0, updatedAt: 0, updatedAtStr: '',
    };
    entries.push(e);
  }
  e.label = probe.nodeLabel;
  e.input = uniq([...e.input, ...input]);
  e.output = uniq([...e.output, ...output]);
  if (ev) e.events = mergeEvent(e.events, ev);
  if (probe.addedBy === 'user' || probe.addedBy === 'llm') e.learnedBy = probe.addedBy;
  e.evidence += 1;
  e.updatedAt = now;
  const d = new Date(now); const p = (x: number) => String(x).padStart(2, '0');
  e.updatedAtStr = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return e;
}