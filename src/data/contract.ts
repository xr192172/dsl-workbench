/* ============================================================
   contract —— 前端运行时契约校验（API Contract Hardening）
   · 后端 zod 单源（design-canvas/src/api/contract.ts）经 gen:endpoints_schema
     生成 endpoints.schema.json，本项目镜像到 src/data/schema/endpoints.schema.json。
   · 本模块在 api.ts 的 api<T>()/apiPost<T>() 统一入口对命中契约的响应做
     ajv 运行时校验 + `_api` 版本核对；不符 → 抛「契约不符」，调用方明示，
     不静默渲染错图。
   · 只对已定义的派生+核心端点生效；未纳入 schema 的端点保持现状（渐进，不一次推全）。
   ⚠ 若改后端 contract.ts（zod），须重跑 npm run gen:endpoints_schema 同步本镜像，
     否则前端校验反映旧契约 → 正常响应会被判「契约不符」而抛错（这正是契约硬化要暴露的漂移）。
   ============================================================ */
import { Ajv, type ErrorObject } from 'ajv';
import endpoints from './schema/endpoints.schema.json';

/** 前端期望的响应版本（与后端 contract.ts API_VERSION 对齐） */
export const API_VERSION = 1;
/** 响应顶层版本字段名 */
export const RESPONSE_SCHEMA_AT = '_api';

/** path 前缀 → endpoints.schema.json 的 definitions 键 */
const PATH_TO_SCHEMA: Record<string, string> = {
  '/api/features': 'features',
  '/api/save': 'save',
  '/api/overview': 'overview',
  '/api/mind-map-teach': 'mind-map-teach',
  '/api/mind-map': 'mind-map',
  '/api/archify-demo': 'archify-demo',
};

const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
const compiled = new Map<string, (data: unknown) => boolean>();

function contractSchemaFor(path: string): string | null {
  // 前缀最长优先（否则 /api/mind-map 会先命中短的通用前缀；这里键无包含关系，逐条匹配即可）
  for (const prefix of Object.keys(PATH_TO_SCHEMA)) {
    if (path.startsWith(prefix)) return PATH_TO_SCHEMA[prefix];
  }
  return null;
}

/** 对命中契约的响应做运行时校验：版本不符 / 缺字段 → 抛「契约不符」 */
export function assertApiContract(path: string, data: unknown): void {
  const schemaKey = contractSchemaFor(path);
  if (!schemaKey) return; // 未纳入 schema 的端点保持现状
  const schema = (endpoints as unknown as { definitions?: Record<string, unknown> }).definitions?.[schemaKey];
  if (!schema) return;

  let validate = compiled.get(schemaKey);
  if (!validate) {
    validate = ajv.compile(schema);
    compiled.set(schemaKey, validate);
  }

  const versionOk = (data as Record<string, unknown> | null)?.[RESPONSE_SCHEMA_AT] === API_VERSION;
  const shapeOk = validate(data);
  if (!shapeOk || !versionOk) {
    const detail = versionOk
      ? ((validate as { errors?: ErrorObject[] }).errors || [])
          .map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`)
          .join('; ')
      : `_api 版本不符（期望 ${API_VERSION}）`;
    throw new Error(`契约不符 · ${schemaKey}（${path}）：${detail}`);
  }
}