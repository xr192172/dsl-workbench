import type { IRProject } from '../ir/types';
import { normalizeProject } from '../adapter/normalize';
import { getOverview, getMindMapTeach } from './api';
import type { NavOverview, NavMindMap } from './api';
import { normalizeNav } from '../adapter/nav';
// 真实 design-canvas DSL（二次提炼：从原始 JSON 归一化为 IR）
import rawConveyor from './raw/conveyor.json';

/**
 * 数据源：项目 + 其原始 DSL。
 * rawDsl 是「校验的输入」——加载/切换数据源时，validation.ts 对这份原始 DSL 做
 * schema + 语义锚定校验，错误当场标红画布节点/边（阶段 B · P0）。
 * 仅保留真实数据源：本地快照 conveyor + 后端实时(live/nav)，不引入虚构骨架。
 */
export interface DataSource { id: string; label: string; project: IRProject; isReal: boolean; rawDsl?: unknown }

export const sources: DataSource[] = [
  // 默认 = 真实 design-canvas DSL：顶层大功能 + 下钻小功能（大功能套小功能）
  { id: 'conveyor', label: '真实 DSL · 上下文传送带', project: normalizeProject(rawConveyor as any), isReal: true, rawDsl: rawConveyor },
];

/**
 * 四层下钻导航数据源：拉后端 overview（软件介绍）+ mind-map-teach（功能→路径→文件），
 * 经 adapter/nav 归一化为严格四层 IR。失败（后端不可达 / feature 不存在）→ null，调用方回退。
 */
export async function resolveNavSource(feature: string): Promise<DataSource | null> {
  try {
    const ov: NavOverview = await getOverview(feature);
    const mm: NavMindMap | null = await getMindMapTeach(feature);
    const mmRoot = mm?.root ?? ov.mind_map?.root;
    const project = normalizeNav(ov, mmRoot, mm?.flows);
    return {
      id: 'nav:' + feature,
      label: `四层导航 · ${ov.title || feature}`,
      project,
      isReal: true,
    };
  } catch {
    return null;
  }
}