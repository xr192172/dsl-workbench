/* ============================================================
   validation —— 浏览器内 DSL 校验（阶段 B · P0）
   · 后端 design-canvas validator.ts（ajv + JSON Schema + 语义锚定）的浏览器移植。
   · 数据源（真实 DSL / 未来 P1 可编辑 DSL 源码）一变 → 校验 → 画布当场标红。
   · 与后端同构：schema 失败即止（allErrors 全量收集）；schema 通过后再跑
     geometry/semantic/reasoning 语义锚定校验。
   · 额外产出「节点/边定位」：每个错误尽量映射到涉及节点/边 id，供画布标红。
   ⚠ schema 镜像：本文件 import 的 design_dsl.schema.json 是
     design-canvas/schema/design_dsl.schema.json 的镜像，协议层 schema 变更需同步。
   ============================================================ */
import { Ajv, type ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';
import schema from './data/raw/design_dsl.schema.json';

export interface DSLSchemaIssue {
  msg: string;          // 人类可读错误（与后端 validator 格式一致）
  keyword?: string;     // schema 关键字 或 语义标签（duplicate_id / dangling_edge / ...）
  nodeId?: string;      // 涉及的节点 id（画布标红）
  edgeId?: string;      // 涉及的边 id（画布标红）
}

export interface DSLValidation {
  valid: boolean;
  issues: DSLSchemaIssue[];
  /** 按节点 id 分组（画布标红） */
  nodeErrs: Map<string, DSLSchemaIssue[]>;
  /** 按边 id 分组（画布标红） */
  edgeErrs: Map<string, DSLSchemaIssue[]>;
}

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validateSchema = ajv.compile(schema as any);

/* —— 工具：收集并分组 —— */
function fmt(e: ErrorObject): string {
  const path = e.instancePath || '(root)';
  return `[${e.keyword}] ${path}: ${e.message ?? ''}`;
}

/** 把 ajv instancePath 映射到节点/边 id（如 /geometry/nodes/2/id → 第 2 个节点） */
function targetFromPath(path: string, dsl: any): { nodeId?: string; edgeId?: string } {
  const nm = path.match(/^\/geometry\/nodes\/(\d+)/);
  if (nm && dsl?.geometry?.nodes?.[+nm[1]]?.id) return { nodeId: dsl.geometry.nodes[+nm[1]].id };
  const em = path.match(/^\/geometry\/edges\/(\d+)/);
  if (em && dsl?.geometry?.edges?.[+em[1]]?.id) return { edgeId: dsl.geometry.edges[+em[1]].id };
  const am = path.match(/^\/annotations\/(\d+)/);
  if (am && dsl?.annotations?.[+am[1]]) {
    const t = dsl.annotations[+am[1]].target_id || dsl.annotations[+am[1]].node_id;
    if (t) return { nodeId: t };
  }
  return {};
}

/* —— 语义锚定（与后端 validateSemanticAnchoring 对应） —— */
function validateSemanticAnchoring(dsl: any): DSLSchemaIssue[] {
  const out: DSLSchemaIssue[] = [];

  // 1. nodes.id 唯一
  const seen = new Map<string, number>();
  for (const node of dsl.geometry.nodes) {
    const count = (seen.get(node.id) ?? 0) + 1;
    seen.set(node.id, count);
    if (count === 2) {
      out.push({ msg: `[duplicate_id] geometry.nodes.id "${node.id}" 重复出现`, keyword: 'duplicate_id', nodeId: node.id });
    }
  }

  // 2. edges.from / edges.to 必须在 nodes 中存在
  const nodeIds = new Set(dsl.geometry.nodes.map((n: any) => n.id));
  for (const edge of dsl.geometry.edges ?? []) {
    if (!nodeIds.has(edge.from)) {
      out.push({ msg: `[dangling_edge] edge "${edge.id}".from "${edge.from}" 在 geometry.nodes 中找不到`, keyword: 'dangling_edge', edgeId: edge.id, nodeId: edge.from });
    }
    if (!nodeIds.has(edge.to)) {
      out.push({ msg: `[dangling_edge] edge "${edge.id}".to "${edge.to}" 在 geometry.nodes 中找不到`, keyword: 'dangling_edge', edgeId: edge.id, nodeId: edge.to });
    }
  }

  // 3. semantic.files.id 必须在 nodes 中存在（锚定完整性）
  if (dsl.semantic?.files) {
    for (const file of dsl.semantic.files) {
      if (!nodeIds.has(file.id)) {
        out.push({ msg: `[anchor_broken] semantic.files.id "${file.id}" 在 geometry.nodes 中找不到对应节点`, keyword: 'anchor_broken', nodeId: file.id });
      }
    }
  }

  // 4. annotations.target_id 应指向 node.id 或 edge.id
  const edgeIds = new Set((dsl.geometry.edges ?? []).map((e: any) => e.id));
  for (const anno of dsl.annotations ?? []) {
    const target = anno.target_id || anno.node_id;
    if (target && !nodeIds.has(target) && !edgeIds.has(target)) {
      out.push({ msg: `[dangling_annotation] annotation "${anno.id}".target_id "${target}" 既不在 nodes 也不在 edges 中`, keyword: 'dangling_annotation', nodeId: target });
    }
  }

  return out;
}

/* —— reasoning 引用完整性（与后端 validateReasoningIntegrity 对应） —— */
function validateReasoningIntegrity(dsl: any): DSLSchemaIssue[] {
  const out: DSLSchemaIssue[] = [];
  const reasoning = dsl.reasoning;
  if (!reasoning) return out;
  const nodeIds = new Set(dsl.geometry.nodes.map((n: any) => n.id));

  if (reasoning.entry && !nodeIds.has(reasoning.entry.node)) {
    out.push({ msg: `[reasoning_entry_broken] reasoning.entry.node "${reasoning.entry.node}" 在 geometry.nodes 中找不到`, keyword: 'reasoning_entry_broken', nodeId: reasoning.entry.node });
  }

  const stepIds = new Set<string>();
  for (const step of reasoning.steps ?? []) {
    if (stepIds.has(step.id)) {
      out.push({ msg: `[reasoning_dup_step] reasoning.steps.id "${step.id}" 重复出现`, keyword: 'reasoning_dup_step' });
    }
    stepIds.add(step.id);
    if (!nodeIds.has(step.node)) {
      out.push({ msg: `[reasoning_step_node_broken] reasoning.steps "${step.id}".node "${step.node}" 在 geometry.nodes 中找不到`, keyword: 'reasoning_step_node_broken', nodeId: step.node });
    }
  }

  const stepCount = reasoning.steps?.length ?? 0;
  for (const fold of reasoning.folds ?? []) {
    if (fold.at_step < 1 || fold.at_step > stepCount) {
      out.push({ msg: `[reasoning_fold_range] reasoning.folds.at_step "${fold.at_step}" 超出步骤范围 1..${stepCount}`, keyword: 'reasoning_fold_range' });
    }
    if (!nodeIds.has(fold.node)) {
      out.push({ msg: `[reasoning_fold_node_broken] reasoning.folds.at_step "${fold.at_step}".node "${fold.node}" 在 geometry.nodes 中找不到`, keyword: 'reasoning_fold_node_broken', nodeId: fold.node });
    }
    for (const sid of fold.folded) {
      if (!stepIds.has(sid)) {
        out.push({ msg: `[reasoning_fold_step_broken] reasoning.folds.at_step "${fold.at_step}".folded "${sid}" 在 steps 中找不到`, keyword: 'reasoning_fold_step_broken' });
      }
    }
  }

  return out;
}

/**
 * 校验 DSL 对象（浏览器端）。返回 valid + 全部错误 + 节点/边分组定位。
 * 与后端 validateDSL 行为对齐：schema 失败即止；schema 通过后跑语义锚定 + reasoning。
 */
export function validateDSL(dsl: unknown): DSLValidation {
  const issues: DSLSchemaIssue[] = [];
  const nodeErrs = new Map<string, DSLSchemaIssue[]>();
  const edgeErrs = new Map<string, DSLSchemaIssue[]>();
  const add = (iss: DSLSchemaIssue) => {
    issues.push(iss);
    if (iss.nodeId) {
      const arr = nodeErrs.get(iss.nodeId) ?? [];
      arr.push(iss);
      nodeErrs.set(iss.nodeId, arr);
    }
    if (iss.edgeId) {
      const arr = edgeErrs.get(iss.edgeId) ?? [];
      arr.push(iss);
      edgeErrs.set(iss.edgeId, arr);
    }
  };

  if (!validateSchema(dsl)) {
    for (const e of validateSchema.errors ?? []) {
      const { nodeId, edgeId } = targetFromPath(e.instancePath, dsl);
      add({ msg: fmt(e), keyword: e.keyword, nodeId, edgeId });
    }
  } else {
    validateSemanticAnchoring(dsl).forEach(add);
    validateReasoningIntegrity(dsl).forEach(add);
  }

  return { valid: issues.length === 0, issues, nodeErrs, edgeErrs };
}
