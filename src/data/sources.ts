import type { IRProject } from '../ir/types';
import { mockProject } from './mock';
import { normalizeProject } from '../adapter/normalize';
// 真实 design-canvas DSL（二次提炼：从原始 JSON 归一化为 IR）
import rawConveyor from './raw/conveyor.json';

export interface DataSource { id: string; label: string; project: IRProject; isReal: boolean }

export const sources: DataSource[] = [
  { id: 'mock', label: '骨架示例 · 用户系统', project: mockProject, isReal: false },
  { id: 'conveyor', label: '真实 DSL · 上下文传送带', project: normalizeProject(rawConveyor as any), isReal: true },
];