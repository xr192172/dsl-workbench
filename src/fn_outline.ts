/**
 * fn_outline —— 函数级大纲悬浮抽屉（自研薄渲染，不引 Monaco/tldraw）。
 *
 * 真懒加载：数据也按需拉取（像编译器/IDE 大纲，不一次下载全量）。
 * - 首屏：GET ?feature=（无 dir）→ 目录清单（轻量：dir/文件数/函数数）
 * - 点开目录：GET ?feature=&dir=X → 该目录函数（含签名/调用/被调用），构建文件→函数层
 * 目录、文件的 <details> 惰性展开：点 summary 才拉数据并构建，避免一次铺开。
 */
import { getFunctionOutline, getFeatureMeta, type FunctionOutlineData, type FunctionDirList, type FunctionOutlineFn, type FuncCallRef } from './data/api';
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
  const crumb = f.feature_name
    ? `<span class="dc-crumb">⚙ <span class="dc-crumb-feat">${esc(f.feature_name)}</span><span class="dc-crumb-sep">/</span><span class="dc-crumb-file">${esc(fileShort)}</span></span>`
    : '';
  const resp = f.file_responsibility
    ? `<div class="dc-responsibility" title="该文件职责（DSL）">${esc(f.file_responsibility)}</div>`
    : '';
  const doc = f.doc ? `<div class="dc-doc" title="函数语义注释（源码提取）">💬 ${esc(f.doc)}</div>` : '';
  return `<details class="dc-fn" data-fnname="${esc(f.name)}" data-file="${esc(f.file)}" data-line="${f.start_line}">
    <summary>
      ${crumb}
      <span class="dc-fnname">${esc(f.name)}</span>
      <span class="dc-fnln">L${f.start_line}</span>
      ${recursiveHtml}
      <span class="dc-fnstat">${f.calls.length}调 · ${f.called_by.length}被调</span>
    </summary>
    <div class="dc-fndetail">
      ${resp}
      ${doc}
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

/** 目录层的 HTML：只渲染 summary + 空 body（含 data-lazydir，点击时拉取该目录） */
function dirNode(d: { dir: string; files: number; fns: number }): string {
  return `<details class="dc-dirgroup" data-dir="${esc(d.dir)}">
    <summary><span class="dc-dirsym">📁</span><span class="dc-dname">${esc(d.dir === '.' ? '（根）' : d.dir)}</span><span class="dc-count">${d.files} 文件 · ${d.fns} 函数</span></summary>
    <div class="dc-filelist" data-lazydir="${esc(d.dir)}"><div class="dc-loading">加载 ${esc(d.dir)}…</div></div>
  </details>`;
}

/** 目录层内：文件 → 函数 块（功能层之下复用） */
function buildFilesBlock(fns: FunctionOutlineFn[]): string {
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
      <div class="dc-fnlist">${ffns.map(fnRow).join('')}</div>
    </details>`;
  }).join('');
}

/** 由某目录的函数数据构建「功能 → 文件 → 函数」层：
 *  - 有 DSL feature 投影 → 目录 → 功能 → 文件 → 函数（功能为可折叠层）
 *  - 无投影 → 回退如今的 目录 → 文件 → 函数 */
function buildDirHtml(fns: FunctionOutlineFn[]): string {
  if (!fns.length) return '<div class="dc-empty">该目录暂无函数。</div>';
  if (!fns.some((f) => f.feature_name)) return buildFilesBlock(fns);
  const byFeat = new Map<string, FunctionOutlineFn[]>();
  for (const f of fns) {
    const key = f.feature_name || '（未归类）';
    if (!byFeat.has(key)) byFeat.set(key, []);
    byFeat.get(key)!.push(f);
  }
  return [...byFeat.keys()].sort().map((feat) => {
    const ffns = byFeat.get(feat)!;
    return `<details class="dc-featgroup" data-feature="${esc(feat)}">
      <summary><span class="dc-featsym">⚙</span><span class="dc-featname">${esc(feat)}</span><span class="dc-count">${ffns.length} 函数</span></summary>
      <div class="dc-filelist">${buildFilesBlock(ffns)}</div>
    </details>`;
  }).join('');
}

/** 渲染目录清单（懒加载首屏）到容器。点目录时 onLoadDir 异步拉该目录函数填充。 */
export function renderFunctionDirs(el: HTMLElement, data: FunctionDirList, feature: string, onLoadDir: (dir: string, target: HTMLElement) => Promise<void>): void {
  if (!data.dirs.length) {
    el.innerHTML = `<div class="dc-empty">该 feature（${esc(feature)}）暂无函数级数据。</div>`;
    return;
  }
  const total = data.dirs.reduce((a, d) => a + d.fns, 0);
  el.innerHTML = `
    <div class="dc-bar">
      <span class="dc-title">函数级大纲 · ${esc(feature)}</span>
      <span class="dc-db">${total} 函数 · ${data.dirs.length} 目录</span>
    </div>
    <div class="dc-tree" data-role="tree">${data.dirs.map(dirNode).join('')}</div>`;

  // 点目录 summary → 该 details 展开时异步拉取该目录函数
  el.querySelector<HTMLElement>('[data-role="tree"]')?.addEventListener('click', (ev) => {
    const sum = (ev.target as HTMLElement).closest?.('summary');
    if (!sum) return;
    const detail = sum.closest('details') as HTMLDetailsElement | null;
    if (!detail || !detail.matches('.dc-dirgroup')) return;
    const lazy = detail.querySelector<HTMLElement>('[data-lazydir]');
    if (!lazy) return;
    const dir = lazy.dataset.lazydir!;
    // 展开时（首次）异步拉取；已加载则不重复
    if (!lazy.dataset.loaded) {
      lazy.dataset.loaded = '1';
      void onLoadDir(dir, lazy).catch(() => {
        lazy.innerHTML = `<div class="dc-empty">加载 ${esc(dir)} 失败</div>`;
      });
    }
  });

  // 行内跳转到源码文件（委托到 tree）
  el.addEventListener('goto-file-delegate', () => { /* placeholder */ });
}

/** 打开悬浮窗并加载（懒加载：首屏只拉目录清单） */
export async function openFnOutline(
  container: HTMLElement,
  opts: { feature?: string | null; projectDir?: string | null },
): Promise<void> {
  const feature = opts.feature;
  if (!feature) {
    container.innerHTML = '<div class="dc-empty">未指定 feature，无法加载函数级大纲。</div>';
    return;
  }
  container.innerHTML = '<div class="dc-loading">正在加载函数级大纲（目录）…</div>';
  let projectDir = opts.projectDir;
  if (!projectDir) {
    try {
      const meta = await getFeatureMeta(feature);
      projectDir = meta?.source_root ?? null;
    } catch { /* 后端自会找 cache */ }
  }
  try {
    // 首屏只拉目录清单（无 dir）
    const first = await getFunctionOutline(feature, projectDir);
    if (!('dirs' in first)) throw new Error('后端未返回目录清单');
    renderFunctionDirs(container, first as FunctionDirList, feature, async (dir, target) => {
      const data = await getFunctionOutline(feature, projectDir, dir) as FunctionOutlineData;
      const fns = data.functions ?? [];
      target.innerHTML = buildDirHtml(fns);
      // 绑定行内跳转
      target.querySelectorAll<HTMLElement>('[data-role="gotofile"]').forEach((node) => {
        node.addEventListener('click', () => {
          const fn = node.closest<HTMLElement>('.dc-fn');
          const file = fn?.dataset.file;
          const line = fn?.dataset.line;
          if (file) {
            window.dispatchEvent(new CustomEvent('dslw-gotofile', { detail: { file, line: Number(line || 0) } }));
          }
        });
      });
    });
  } catch (e: any) {
    container.innerHTML = `<div class="dc-empty">加载失败：${esc(e?.message || String(e))}。<br>请确认后端 serve（${esc(API_BASE)}）已启动、且该 feature 已 import_project（建立符号缓存）。</div>`;
  }
}