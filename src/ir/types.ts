/* ============================================================
   IR —— 前端唯一面向的内部模型（契约层）
   任何来源（design-canvas DSL / 人审定的骨架 / 未来其他）都经
   normalize 归一化到这里，UI 永远不直接接触原始 DSL。
   ============================================================ */

export type IRStatus = 'ok' | 'warn' | 'info' | 'gray' | 'focus';
export type IRLayer = 'main' | 'detail';

// —— 运行时(局部探针数据源)：来自 DSL 的 animations_v2.flows ——
// 端口形状标签是"静态契约"；runtime 是"真跑起来会流过什么数据、可能出什么异常"
export interface RuntimeTraceStep {
  outcome: 'ok' | 'error' | 'panic';
  label?: string;          // 人友好的观测描述
  errorCode?: string;
  severity?: 'expected' | 'unexpected';  // unexpected = 疑似 bug，自动埋 LLM 探针
}
export interface IRNodeRuntime {
  api?: string;            // 该卡暴露的运行接口（如 Compose / L0Content / Format）
  emits?: string[];        // 该卡真实产出的数据名（flows.value.fields 字段名）
  receives?: string[];     // 流入该卡的数据名
  trace?: RuntimeTraceStep[];  // 可重放的运行事件序列（仅带 mock_results 的流）
}

// 一个"视图"= 一块可渲染的画布（顶层 或 某个容器的细分子图）
export interface IRView {
  id: string;
  label: string;
  width: number;
  height: number;
  layout: string;
  nodes: IRNode[];
  edges: IREdge[];
  // 子图基色提示（用于继承顶层风格）
  tint?: string;
  // 默认画出数据流边（免连线设计的例外）：L3 实现路径 / L4 文件视图开启，
  // 让「管线承接 / 文件产出-消费」一眼可见；未开启时仍走「选中节点才亮边」的免连线。
  showEdges?: boolean;
}

export interface IRNode {
  id: string;
  label: string;
  role: string;            // 归一化的角色（stage / actor / port / container …）
  type: string;            // 来源原始 type（保留兜底）
  layer: IRLayer;
  status: IRStatus;
  statusText: string;
  x: number;
  y: number;
  w: number;
  h: number;
  // 来源已有坐标（true = 尊重坐标；false = 待自动布局）
  hasPos: boolean;
  style?: { accent?: string };
  // 端口数据形状（序列化为 "in/out" 描述，供 io 面板）
  shapes?: { in?: string; out?: string };
  // 出边/入边针脚（契约投影的数据形态名列表）：L3 实现路径步骤卡渲染「吃什么/吐什么」
  pins?: { in?: string[]; out?: string[] };
  // 管线缺口（二期：后端按数据名推导的跨步骤数据流断点 → 疑漏一步）。
  // 步骤卡据此打警示角标；点开面板 issues 可读完整人话说明。
  gaps?: { kind: string; data?: string; msg: string }[];
  // 运行时（真实运行事件 / 数据名 / 异常轨迹：探针观测的数据源）
  runtime?: IRNodeRuntime;
  // 细分：点进去就是它的子图（"细分展开顶层"）
  children?: IRView;
  panel?: IRPanel;
  /** 该卡对应的源码文件相对路径（L4 文件视图/真实 DSL 文件节点）→ 供「跳转到文件」在文件管理器中定位 */
  file?: string;
  /** 本节点自有决策（单点所有；上层向上并集投影不复制，渲染时递归收集后代折行） */
  decisions?: IRNodeDecision[];
}

export interface IREdge {
  id: string;
  from: string;
  to: string;
  label: string;
  kind: 'flow' | 'contains' | 'cross';
  stroke?: string;
  dash?: string;
  active?: boolean;
  // 轻量边（如 L3 的顺序承接边）：细灰、无箭头、不画标签，只保证管线视觉连续
  light?: boolean;
  // 边级设计意图（overlay 缺口③落进 base edge.intent）：A 为何依赖 B / 边界归属
  intent?: { reason?: string; boundary?: string };
}

export interface IRPanel {
  badge: { text: string; cls: string };
  title: string;
  subtitle: string;
  statusText: string;
  explain?: { what: string; why: string };
  issues: IRIssue[];
  params: IRParam[];
  code?: IRCode[];
  decisions?: IRDecision[];
  io?: { input: string; output: string };
}

export interface IRIssue {
  id: string;
  tag: string;
  tagCls: string;
  title: string;
  desc: string;
  severe?: boolean;
  resolved?: boolean;
}

export interface IRParam {
  id: string;
  label: string;
  desc: string;
  type: 'text' | 'select' | 'toggle' | 'code' | 'range' | 'number' | 'unit';
  value: string | number | boolean;
  min?: number;
  max?: number;
  unit?: string;
}

export interface IRCode {
  id: string;
  path: string;
  responsibility: string;
  apis: string[];
  deps: string[];
}
export interface IRDecision {
  topic: string;
  conclusion: string;
  reason: string;
  status: string;
}

/** 设计决策（单点所有：只挂该节点自己定的事；上层「向上并集」投影时不复制，靠递归收集去展示）。
 *  镜像后端 NodeDecision 的展示子集（summary/rationale/status/author/updated_at + 版本史）。 */
export interface IRNodeDecision {
  summary: string;
  rationale?: string;
  status?: string;
  thread?: string;
  author?: string;
  updated_at?: string;
  versions?: Array<{ at: string; author?: string; summary: string }>;
}

// 一个项目 = 多个根视图（这里先支持单根 + 递归细分）
export interface IRProject {
  id: string;
  title: string;
  status: string;
  root: IRView;
  datasource: string;
  // 结构化目标/方向（feature 级，来自 base meta.goals，overlay 缺口④）
  goals?: IRGoal[];
}

export interface IRGoal {
  id?: string;
  title: string;
  description?: string;
  status?: string;
}