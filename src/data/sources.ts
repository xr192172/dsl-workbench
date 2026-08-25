import type { IRProject } from '../ir/types';
import { mockProject } from './mock';
import { normalizeProject } from '../adapter/normalize';
// 真实 design-canvas DSL（二次提炼：从原始 JSON 归一化为 IR）
import rawConveyor from './raw/conveyor.json';

export interface DataSource { id: string; label: string; project: IRProject; isReal: boolean }

export const sources: DataSource[] = [
  // 默认 = 真实 design-canvas DSL：顶层大功能 + 下钻小功能（大功能套小功能）
  { id: 'conveyor', label: '真实 DSL · 上下文传送带', project: normalizeProject(rawConveyor as any), isReal: true },
  // 示例 = 你满意的顶层视觉骨架（纯顶层、无细分），保留可切
  { id: 'mock', label: '骨架示例 · 用户系统', project: mockProject, isReal: false },
];