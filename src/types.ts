// 节点状态语义
export type NodeStatusKind = 'ok' | 'warn' | 'info' | 'gray' | 'focus';

export interface NodePosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

// DSL 沙盘节点
export interface FlowNode {
  id: string;
  name: string;
  desc: string;
  icon: string; // lucide icon 名
  statusKind: NodeStatusKind;
  statusText: string;
  footer: string;
  footerBadge?: { text: string; cls: string };
  x: number;
  y: number;
  width: number;
  focus?: boolean;
  // 详情面板数据（可选，未提供则用通用模板）
  panel?: PanelData;
}

export interface Edge {
  from: string;
  to: string;
  active?: boolean;
}

// 详情面板
export interface PanelData {
  badge: { text: string; cls: string };
  title: string;
  subtitle: string;
  explain: { what: string; why: string };
  issues?: Issue[];
  params?: Param[];
  io?: { input: string; output: string };
}

export interface Issue {
  id: string;
  tag: string;
  tagCls: string; // badge class
  title: string;
  desc: string;
  severe?: boolean;
  resolved?: boolean;
}

export type ParamType = 'number' | 'text' | 'range' | 'select' | 'toggle' | 'unit';

export interface Param {
  id: string;
  label: string;
  desc: string;
  type: ParamType;
  value?: string | number | boolean;
  min?: number;
  max?: number;
  options?: string[];
  unit?: string;
}

export type ViewMode = 'global' | 'detail';
export type PanelTab = 'params' | 'issues' | 'io';
export type FeedbackAction = '保留' | '修改' | '删除' | '新增';

export const WORLD_SIZE = { w: 1280, h: 520 };