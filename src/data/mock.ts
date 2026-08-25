/* ============================================================
   mock —— 你满意的"顶层视觉骨架"，固化为同一 IR 形态。
   与真实 conveyor 共用一个渲染器；区别在于它没有细分（纯顶层）。
   ============================================================ */
import type { IRNode, IRProject, IRView, IREdge } from '../ir/types';

export type { IRProject };

type PanelPatch = { issues?: any[]; params?: any[]; io?: any };
function node(
  id: string, label: string, status: IRNode['status'], statusText: string,
  x: number, y: number, w: number, panel: PanelPatch, opts: { desc?: string; focus?: boolean; badge?: { text: string; cls: string } } = {},
): IRNode {
  return {
    id, label,
    role: 'stage', type: 'stage', layer: 'main',
    status, statusText, x, y, w, h: 120, hasPos: true,
    style: undefined,
    panel: {
      badge: opts.badge || { text: statusText, cls: statusCls(status) },
      title: label,
      subtitle: opts.desc || '',
      statusText,
      issues: panel?.issues || [],
      params: panel?.params || [],
      io: panel?.io,
    },
  };
}
function statusCls(s: IRNode['status']): string {
  return s === 'ok' ? 'dslw-badge-ok' : s === 'warn' ? 'dslw-badge-warn' : s === 'info' ? 'dslw-badge-info' : s === 'focus' ? 'dslw-badge-dark' : 'dslw-badge-gray';
}
const P = (issues: any[], params: any[], io?: any) => ({ issues, params, io });

export const mockProject: IRProject = {
  id: 'mock_user_system', title: '用户管理系统 v2.3（骨架示例）', status: 'done', datasource: '人工审定骨架',
  root: {
    id: 'mock_root', label: '用户管理系统', width: 1280, height: 560, layout: 'spine',
    nodes: [
      node('file-scanner', '文件扫描器', 'ok', '正常', 60, 80, 180, P([], [
        { id: 'depth', label: '扫描深度', desc: '递归遍历最大层级', type: 'range', value: 6, min: 1, max: 20 },
        { id: 'ignore', label: '忽略规则', desc: '逗号分隔跳过的路径', type: 'text', value: 'node_modules,dist' },
      ]), { desc: '自动读取目标程序的所有文件和目录结构' }),
      node('dsl-generator', 'DSL 生成器', 'ok', '正常', 300, 80, 180, P([], [
        { id: 'mode', label: '映射模式', desc: '结构→DSL 映射风格', type: 'select', value: '严格' },
        { id: 'dedupe', label: '去重合并', desc: '自动合并重复节点', type: 'toggle', value: true },
      ]), { desc: '把程序结构转换成设计版描述语言' }),
      node('compute-processor', '运算处理器', 'warn', '有问题', 540, 180, 180, P([
        { id: 'p1', tag: '建议', tagCls: 'dslw-badge-warn', title: '超时时间设置偏短', desc: '30秒对大型转换可能不够，建议调到60秒。' },
        { id: 'p2', tag: '需确认', tagCls: 'dslw-badge-danger', title: '检测到循环依赖', desc: '模块A↔模块B互相引用，可能死循环，需人工判断。', severe: true },
      ], [
        { id: 'timeout', label: '超时时间', desc: '单次运算最长耗时', type: 'text', value: '30 秒' },
        { id: 'strategy', label: '错误处理', desc: '出错时如何处理', type: 'select', value: '停止并通知' },
      ]), { desc: '对DSL进行规则运算、优化和转换', badge: { text: '2个问题待确认', cls: 'dslw-badge-warn' } }),
      node('new-dsl-output', '新DSL输出', 'info', '待确认', 780, 80, 180, P([], [
        { id: 'expose-meta', label: '附带元数据', desc: '是否输出 schema 与变更日志', type: 'toggle', value: true },
      ]), { desc: '生成优化后的DSL及其附属数据', badge: { text: '等待审阅', cls: 'dslw-badge-info' } }),
      node('issue-detector', '问题检测器', 'warn', '有问题', 540, 340, 180, P([
        { id: 'i1', tag: '需确认', tagCls: 'dslw-badge-danger', title: '字段类型不一致', desc: 'A.email 在 R01 是 string，在 R02 当 object 用。', severe: true },
        { id: 'i2', tag: '建议', tagCls: 'dslw-badge-warn', title: '缺少索引字段', desc: '高频查询路径没有索引，可能影响性能。' },
      ], [
        { id: 'strictness', label: '检测严格度', desc: '检测规则敏感度', type: 'range', value: 7, min: 1, max: 10 },
      ]), { desc: 'AI自动检查DSL中的潜在问题和风险', badge: { text: '发现 5 个问题', cls: 'dslw-badge-warn' } }),
      node('review-desk', '人工审核台', 'focus', '进行中', 300, 320, 220, P([], [
        { id: 'auto-apply', label: '自动采纳安全项', desc: '低风险建议自动采纳', type: 'toggle', value: true },
        { id: 'approver', label: '审批策略', desc: '回写底层代码的确认方式', type: 'select', value: '逐层确认' },
      ]), { desc: '由你来审阅、修改、确认每个环节', badge: { text: '你正在这里', cls: 'dslw-badge-dark' } }),
      node('dsl-writer', 'DSL 回写器', 'gray', '未开始', 780, 340, 180, P([], [
        { id: 'auto-commit', label: '自动提交', desc: '回写后自动生成提交', type: 'toggle', value: true },
        { id: 'dryrun', label: '预演模式', desc: '先模拟不真正写入', type: 'toggle', value: true },
      ]), { desc: '定稿后同步回底层程序代码', badge: { text: '等待定稿', cls: 'dslw-badge-gray' } }),
    ] as IRNode[],
    edges: [
      { id: 'e1', from: 'file-scanner', to: 'dsl-generator', label: '', kind: 'flow' },
      { id: 'e2', from: 'dsl-generator', to: 'compute-processor', label: '', kind: 'flow' },
      { id: 'e3', from: 'compute-processor', to: 'new-dsl-output', label: '', kind: 'flow' },
      { id: 'e4', from: 'compute-processor', to: 'issue-detector', label: '', kind: 'flow', active: true },
      { id: 'e5', from: 'compute-processor', to: 'review-desk', label: '', kind: 'flow', active: true },
      { id: 'e6', from: 'issue-detector', to: 'review-desk', label: '', kind: 'flow', active: true },
      { id: 'e7', from: 'new-dsl-output', to: 'review-desk', label: '', kind: 'flow', active: true },
      { id: 'e8', from: 'review-desk', to: 'dsl-writer', label: '', kind: 'flow' },
    ] as IREdge[],
  } as IRView,
};