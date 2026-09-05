/**
 * fn_outline —— 函数级大纲悬浮抽屉（自研薄渲染，不引 Monaco/tldraw）。
 *
 * 形态：右侧悬浮抽屉，目录 → 文件 → 函数 三级可折叠树（<details>）。
 * - 目录头：目录名 + 函数数
 * - 文件头：文件名 + 函数数
 * - 函数行：函数名 + 行号 + 回环章；点开显示签名、文件、调用/被谁调用、回环说明
 *
 * 懒加载：后端一次全量返回（不做函数截断，像编译器一样数据完整），前端只渲染「目录
 * 层」，目录/文件 details 展开时（toggle）才构建其下一层 DOM——数据永远完整，DOM 按需。
 */
import { getFunctionOutline, getFeatureMeta, type FunctionOutlineData, type FunctionOutlineFn, type FuncCallRef } from './data/api';
import { API_BASE } from './data/api';

const esc = (s: string): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function refLabel(r: FuncCallRef): string {
  return `${r.name}@${r.cross ? '跨文件' : (r.file.split('/').pop() || r.file)}:L${r.line}`;
}

/** 单个函数行：签名 + 调用/被调用/回环详情 */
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

/** 生成目录层的 HTML：只渲染 summary + 空 body（data-lazy 占位，展开时构建文件层） */
function dirNode(dir: string, fileCount: number, fnCount: number): string {
  return `<details class="dc-dirgroup" data-dir="${esc(dir)}">
    <summary><span class="dc-dirsym">📁</span><span class="dc-dname">${esc(dir === '.' ? '（根）' : dir)}</span><span class="dc-count">${fileCount} 文件 · ${fnCount} 函数</span></summary>
    <div class="dc-filelist" data-lazy="dir:${esc(dir)}" data-dir="${esc(dir)}"></div>
  </details>`;
}

/** 构建某目录下的文件层（懒展开时调用）：渲染文件 details（内含 data-lazy 函数层占位） */
function buildFileList(data: FunctionOutlineData, dir: string): string {
  const fns = data.functions.filter((f) => (f.dir && f.dir !== '.' ? f.dir : '.') === dir);
  const byFile = new Map<string, FunctionOutlineFn[]>();
  for (const f of fns) {
    const base = f.file.split('/').pop() || f.file;
    if (!byFile.has(base)) byFile.set(base, []);
    byFile.get(base)!.push(f);
  }
  return [...byFile.keys()].sort().map((name) => {
    const ffns = byFile.get(name)!;
    return `<details class="dc-filegroup" data-file="${esc(name)}">
      <summary><span class="dc-filesym">📄</span><span class="dc-fname">${esc(name)}</span><span class="dc-count">${ffns.length} 函数</span></summary>
      <div class="dc-fnlist" data-lazy="file:${esc(name)}" data-dir="${esc(dir)}" data-file="${esc(name)}"></div>
    </details>`;
  }).join('');
}

/** 构建某文件的函数层（懒展开时调用） */
function buildFnList(data: FunctionOutlineData, dir: string, fileName: string): string {
  const fns = data.functions.filter(
    (f) => (f.dir && f.dir !== '.' ? f.dir : '.') === dir && (f.file.split('/').pop() || f.file) === fileName,
  );
  return fns.map(fnRow).join('');
}

/** 渲染函数级大纲到容器（懒加载：目录层常驻，点开才构建子层） */
export function renderFunctionOutline(el: HTMLElement, data: FunctionOutlineData, feature: string): void {
  if (!data.functions.length) {
    el.innerHTML = `<div class="dc-empty">该 feature（${esc(feature)}）暂无函数级数据。</div>`;
    return;
  }
  // 目录 → (文件数, 函数数)
  const byDir = new Map<string, { files: Set<string>; fns: number }>();
  for (const f of data.functions) {
    const d = f.dir && f.dir !== '.' ? f.dir : '.';
    if (!byDir.has(d)) byDir.set(d, { files: new Set(), fns: 0 });
    const b = byDir.get(d)!;
    b.files.add(f.file.split('/').pop() || f.file);
    b.fns += 1;
  }
  const dirRows = [...byDir.keys()].sort()
    .map((d) => { const b = byDir.get(d)!; return dirNode(d, b.files.size, b.fns); })
    .join('');
  el.innerHTML = `
    <div class="dc-bar">
      <span class="dc-title">函数级大纲 · ${esc(feature)}</span>
      <span class="dc-db">${data.functions.length} 函数 · ${byDir.size} 目录</span>
    </div>
    <div class="dc-tree" data-role="tree">${dirRows}</div>`;

  // 懒展开：点击 summary 才构建其下一层（click 委托，比 toggle 冒泡更可靠）。
  // 用 `:scope > [data-lazy]` 只取**直接子**占位——避免多级嵌套时 querySelector 深度
  // 误命中文件层/函数层占位（那是导致「只有几个能点动」的根因）。构建后删占位。
  el.querySelector<HTMLElement>('[data-role="tree"]')?.addEventListener('click', (ev) => {
    const sum = (ev.target as HTMLElement).closest?.('summary');
    if (!sum) return;
    const detail = sum.closest('details') as HTMLDetailsElement | null;
    if (!detail) return;
    const lazy = detail.querySelector<HTMLElement>(':scope > [data-lazy]');
    if (!lazy) return;
    const kind = lazy.dataset.lazy!;
    if (kind.startsWith('dir:')) {
      lazy.innerHTML = buildFileList(data, lazy.dataset.dir!);
    } else if (kind.startsWith('file:')) {
      lazy.innerHTML = buildFnList(data, lazy.dataset.dir!, lazy.dataset.file!);
    }
    delete lazy.dataset.lazy; // 已构建，后续点击不重复
  });

  // 行内跳转到源码文件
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