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

/** 探针观测自动回写契约：合并入/出数据名 + 记录轨迹事件 + 累加证据 */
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