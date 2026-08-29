/* ============================================================
   registry —— 数据名注册表（carrobce 免连线·声明式模型的心脏）
   从当前 IRView 的 flow 边派生数据名，做"两条规则"校验：
   ② 产出名唯一 · ① 有出才有入
   并给"想深究才埋点"的明细：功能C ← 甲取自A · 乙取自B
   ============================================================ */
import type { IRView, IREdge } from './ir/types';

export interface Producer { id: string; label: string }
export interface Consumer { id: string; label: string; via: string }
// 一个"数据名" = 一个产出者(exactly one) + 若干消费方
export interface DataName {
  key: string;            // 生产键 = 产出者 id（保证 ② 产出名唯一）
  name: string;           // 展示名：产出者 → 最后的产出动作
  producer: Producer;
  consumers: Consumer[];  // refCount = 长度；>1 即"被多处引用"→ 数据池退化信号
}
export interface RegistryIssue {
  id: string;
  tag: string;
  tagCls: string;
  title: string;
  desc: string;
}
export interface Registry {
  names: DataName[];
  nameCount: number;
  isolated: Producer[];      // 完全没参与 flow 的节点（含 contains 容器）
  issues: RegistryIssue[];
  // 明细：功能C ← 甲取自A · 乙取自B
  inDetail: Map<string, Consumer[]>;
}

const FLOW = (e: IREdge) => e.kind === 'flow' || e.kind === 'cross';

export function buildRegistry(view: IRView): Registry {
  const byId = new Map(view.nodes.map((n) => [n.id, n]));
  const flow = view.edges.filter(FLOW);

  // —— 步骤1：按产出者归组，命名唯一 ——
  const namesMap = new Map<string, DataName>();
  for (const e of flow) {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) continue;               // 悬空：from/to 不在本视图 → 跳过
    const key = e.from;
    let d = namesMap.get(key);
    if (!d) {
      d = { key, name: from.label, producer: { id: from.id, label: from.label }, consumers: [] };
      namesMap.set(key, d);
    }
    if (!d.consumers.some((c) => c.id === to.id && c.via === e.label)) {
      d.consumers.push({ id: to.id, label: to.label, via: e.label });
    }
  }
  const names = [...namesMap.values()];

  // —— 明细：每个消费节点的来源 ——
  const inDetail = new Map<string, Consumer[]>();
  for (const e of flow) {
    const from = byId.get(e.from);
    if (!from) continue;
    const arr = inDetail.get(e.to) || [];
    arr.push({ id: from.id, label: from.label, via: e.label });
    inDetail.set(e.to, arr);
  }

  // —— 步骤2：① 有出才有入 —— 消费方引用的名必须在注册表中
  const issues: RegistryIssue[] = [];
  const hasProducer = new Set(names.map((n) => n.key));
  flow.forEach((e, i) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) {
      issues.push({
        id: `rg_dangling_${i}`, tag: '悬空', tagCls: 'dslw-badge-danger',
        title: '数据名没有产出者', desc: `边 ${e.from} → ${e.to} 引用了不存在的节点，无法登记进注册表。`,
      });
    } else if (!hasProducer.has(e.from)) {
      // 理论不触发（按产出键命名）；保留以示"有出才有入"
      issues.push({
        id: `rg_noProducer_${i}`, tag: '悬空', tagCls: 'dslw-badge-warn',
        title: `「${from.label}」只被引用，没有登记产出`, desc: `${to.label} 消费了它，但它自身未声明产出。`,
      });
    }
  });

  // —— ② 产出名唯一 ——重名拒绝登记（同一产出键天然唯一，跨名重复命名在此校验）
  const seenName = new Map<string, string>();
  names.forEach((d) => {
    const prev = seenName.get(d.name);
    if (prev && prev !== d.key) {
      issues.push({
        id: `rg_dup_${d.key}`, tag: '重名', tagCls: 'dslw-badge-warn',
        title: `产出名「${d.name}」已被登记`, desc: `产出名必须全局唯一（一名一定义），请改用不同名。来源: ${prev}。`,
      });
    } else {
      seenName.set(d.name, d.key);
    }
  });

  // —— 孤立节点：完全没参与 flow（可能待接线 / 纯容器 / 该用数据池）——
  // 单节点视图（如某步只涉及 1 个文件）天生无法有边，不算「待接线」，不报。
  // 容器/入口节点（feature/intro/container）：数据流体现在其内部子视图（L3/L4），
  // 无跨功能数据流是正常业务事实（如服务型功能只消费外部输入），不是「待接线」，不报。
  const CONTAINER_ROLES = new Set(['feature', 'intro', 'container', 'capability']);
  const participates = new Set<string>();
  flow.forEach((e) => { participates.add(e.from); participates.add(e.to); });
  const isolated = view.nodes
    .filter((n) => !participates.has(n.id))
    .filter((n) => !CONTAINER_ROLES.has(n.role))
    .map((n) => ({ id: n.id, label: n.label }));
  if (view.nodes.length > 1 && isolated.length) {
    issues.push({
      id: 'rg_isolated', tag: '待接线', tagCls: 'dslw-badge-info',
      title: `${isolated.length} 个节点未参与数据流`,
      desc: isolated.slice(0, 6).map((n) => n.label).join('、') + (isolated.length > 6 ? ` 等 ${isolated.length} 个` : '') + '——没有入/出边，可能是容器、孤立点或该被隐式采集。',
    });
  }

  return { names, nameCount: names.length, isolated, issues, inDetail };
}

// 单个节点的来源明细（埋点展开用：功能C ← 甲取自A · 乙取自B）
export function inSources(reg: Registry, nodeId: string): Consumer[] {
  return reg.inDetail.get(nodeId) || [];
}