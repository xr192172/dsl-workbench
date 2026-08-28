/* ============================================================
   probe —— 卡片局部埋点（运行时局部探针）的契约与纯逻辑
   · 契约层：只管数据形态与判断，不碰 DOM / 状态
   · 生命周期 = 埋(挂探针) → 运行观测 → 拔(移除)/残留自检
   · 呼应 design-canvas「只报告偏差、不自动改」：残留探针只上黄标，不自动拔
   ============================================================ */

export interface Probe {
  id: string;
  nodeId: string;
  nodeLabel: string;
  viewId: string;        // 所在子视图，便于在总台账里定位
  addedAt: number;
  addedAtStr: string;
  addedBy: 'user' | 'llm';
  runs: number;          // 已观测运行次数
  oneShot?: boolean;     // 用完即拔：跑一次自动消失
  // 真回放宿主链第一步函数的参数名（供面板按名提示填写多参/清空无参时的输入）
  entryParams?: string[];
  inputDirty?: boolean;  // 用户是否真的填过入参（未被认作脏输入的空壳 JSON 仍视为未填）
  // 最近一次运行观测：该卡入/出数据名流量
  observed?: { input: string[]; output: string[] };
  // 最近一次观测到的真实运行事件（来自节点 runtime.trace，非模拟）
  lastEvent?: { outcome: 'ok' | 'error' | 'panic'; label?: string; errorCode?: string; severity?: 'expected' | 'unexpected' };
}

// 残留判据：超过阈值次运行仍未拔除 = 疑似 LLM 遗忘埋点
export const RESIDUAL_THRESHOLD = 3;
export function isResidual(probe: Probe): boolean {
  return probe.runs >= RESIDUAL_THRESHOLD;
}

/* —— 端口形状标签：把 normalize 序列化后的 shapes(JSON) 提炼成短标签 ——
   样例 -> "sections[] · tokenBudget:int"  契合卡面尺寸 */
export function shapeLabel(shapes?: { in?: string; out?: string }): { in?: string; out?: string } {
  return { in: shapeDesc(shapes?.in), out: shapeDesc(shapes?.out) };
}
function shapeDesc(s?: string): string {
  if (!s) return '';
  try {
    const obj = JSON.parse(s);
    const props = obj?.properties;
    if (!props || typeof props !== 'object') return '';
    const keys = Object.keys(props);
    if (!keys.length) return '';
    return keys.map((k) => {
      const p = props[k] || {};
      let t = p.type;
      if (Array.isArray(t)) t = t.join('|');
      if (p.type === 'array') t = `${(p.items && p.items.type) || ''}[]`;
      return t && typeof t === 'string' ? `${k}:${t}` : k;
    }).join(' · ');
  } catch {
    return '';
  }
}