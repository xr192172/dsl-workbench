/**
 * fn_outline —— 函数级大纲悬浮抽屉（自研薄渲染，不引 Monaco/tldraw）。
 *
 * 形态：右侧悬浮抽屉，目录 → 文件 → 函数 三级可折叠树（<details>）。
 * - 目录头：目录名 + 函数数
 * - 文件头：文件名（活动函数数）
 * - 函数行：函数名 + 行号 + 回环章；点开显示签名、文件、调用/被谁调用、回环说明
 *
 * 数据源：GET /api/function-outline（后端把缓存 db 汇聚成函数级大纲，只读派生）。
 */
import { getFunctionOutline, getFeatureMeta, type FunctionOutlineData, type FunctionOutlineFn, type FuncCallRef } from './data/api';
import { API_BASE } from './data/api';

const esc = (s: string): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function refLabel(r: FuncCallRef): string {
  return `${r.name}@${r.cross ? '跨文件' : (r.file.split('/').pop() || r.file)}:L${r.line}`;
}

/** 单个函数行为：签名 + 调用/被调用/回环详情 */
function fnRow(f: FunctionOutlineFn): string {
  const calls = f.calls.length ? f.calls.map((c) => `<li>${esc(refLabel(c))}</li>`).join('') : '<li class="dc"><span>无</span></li>';
  const cbs = f.called_by.length ? f.called_by.map((c) => `<li>${esc(refLabel(c))}</li>`).join('') : '<li class="dc"><span>无</span></li>';
  const recursiveHtml = f.recursive ? '<span class="dc-recur" title="自递归调用">回环</span>' : '';
  const fileShort = f.file.split('/').pop() || f.file;
  return `<details class="dc-fn" data-fnname="${esc(f.name)}" data-file="${esc(f.file)}" data-line="${f.start_line}">
    <summary>
      <span class="dc-fnname">${esc(f.name)}</span>
      <span class="dc-fnln">${esc(fileShort)}:${f.start_line}</span>
      ${recursiveHtml}
      <span class="dc-fnstat">${f.calls.length}调 · ${f.called_by.length}被调</span>
    </summary>
    <div class="dc-fndetail">
      <div class="dc-sig">${f.signature ? esc(f.signature) : esc(f.qualified_name || f.name)}</div>
      <div class="dc-file" data-role="gotofile">${esc(f.file)} · L${f.start_line}-${f.end_line}</div>
      ${f.recursive ? '<div class="dc-recnote">⚠ 此函数调用了它自己（自递归 / 回环）。</div>' : ''}
      <div class="dc-cols">
        <div class="dc-col"><div class="dc-colhead">调用了（${f.calls.length}）</div><ul>${calls}</ul></div>
        <div class="dc-col"><div class="dc-colhead">被谁调用（${f.called_by.length}）</div><ul>${cbs}</ul></div>
      </div>
    </div>
  </details>`;
}

/** 文件组 → <details> 文件树（含函数行） */
function fileNode(fname: string, fns: FunctionOutlineFn[]): string {
  return `<details class="dc-filegroup" data-file="${esc(fname)}"${fns.length <= 12 ? '' : ''}>
    <summary><span class="dc-filesym">📄</span><span class="dc-fname">${esc(fname)}</span><span class="dc-count">${fns.length} 函数</span></summary>
    <div class="dc-fnlist">${fns.map(fnRow).join('')}</div>
  </details>`;
}

/** 目录 → <details> 目录树（含文件组） */
function dirNode(dir: string, files: Map<string, FunctionOutlineFn[]>): string {
  const fileRows = [...files.keys()].sort().map((f) => fileNode(f, files.get(f)!)).join('');
  return `<details class="dc-dirgroup" open data-dir="${esc(dir)}">
    <summary><span class="dc-dirsym">📁</span><span class="dc-dname">${esc(dir === '.' ? '（根）' : dir)}</span><span class="dc-count">${[...files.values()].reduce((a, b) => a + b.length, 0)} 函数</span></summary>
    <div class="dc-filelist">${fileRows}</div>
  </details>`;
}

/** 渲染函数级大纲到容器 */
export function renderFunctionOutline(el: HTMLElement, data: FunctionOutlineData, feature: string): void {
  if (!data.functions.length) {
    el.innerHTML = `<div class="dc-empty">该 feature（${esc(feature)}）暂无函数级数据。</div>`;
    return;
  }
  // 目录 → 文件 → 函数 三级组织
  const byDir = new Map<string, Map<string, FunctionOutlineFn[]>>();
  for (const f of data.functions) {
    const d = f.dir && f.dir !== '.' ? f.dir : '.';
    if (!byDir.has(d)) byDir.set(d, new Map());
    const files = byDir.get(d)!;
    const base = f.file.split('/').pop() || f.file;
    if (!files.has(base)) files.set(base, []);
    files.get(base)!.push(f);
  }
  const dirRows = [...byDir.keys()].sort().map((d) => dirNode(d, byDir.get(d)!)).join('');
  const trunc = data.truncated ? `<div class="dc-trunc">⚠ 超过 400 个函数已截断，收窄到某目录可看全部。</div>` : '';
  el.innerHTML = `
    <div class="dc-bar">
      <span class="dc-title">函数级大纲 · ${esc(feature)}</span>
      <span class="dc-db">${data.functions.length} 函数${data.truncated ? '（截断）' : ''}</span>
    </div>
    ${trunc}
    <div class="dc-tree" data-role="tree">${dirRows}</div>`;

  // 行内跳转到源码文件：展开函数详情里点「文件 · L..」→ 通过 reveal/api 打开
  el.querySelectorAll<HTMLElement>('[data-role="gotofile"]').forEach((node) => {
    node.addEventListener('click', () => {
      const fn = node.closest<HTMLElement>('.dc-fn');
      const file = fn?.dataset.file;
      const line = fn?.dataset.line;
      if (file) {
        const evt = new CustomEvent('dslw-gotofile', { detail: { file, line: Number(line || 0) } });
        window.dispatchEvent(evt);
      }
    });
  });
}

/** 打开悬浮窗并加载（首次加载或重新拉取） */
export async function openFnOutline(
  container: HTMLElement,
  opts: { feature?: string | null; projectDir?: string | null },
): Promise<void> {
  const feature = opts.feature;
  if (!feature) {
    container.innerHTML = '<div class="dc-empty">未指定 feature，无法加载函数级大纲。</div>';
    return;
  }
  container.innerHTML = '<div class="dc-loading">正在汇聚函数级大纲…</div>';
  let projectDir = opts.projectDir;
  // project_dir 缺省时用 feature meta 的 source_root 兜底
  if (!projectDir) {
    try {
      const meta = await getFeatureMeta(feature);
      projectDir = meta?.source_root ?? null;
    } catch { /* 忽略，后端自会找 cache */ }
  }
  try {
    const data = await getFunctionOutline(feature, projectDir);
    renderFunctionOutline(container, data, feature);
  } catch (e: any) {
    container.innerHTML = `<div class="dc-empty">加载失败：${esc(e?.message || String(e))}。<br>请确认后端 serve（${esc(API_BASE)}）已启动、且该 feature 已 import_project（建立符号缓存）。</div>`;
  }
}