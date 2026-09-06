/**
 * fn_line —— 功能线「大屏点位」视图（只读，自研薄渲染）。
 *
 * 愿景：每个功能搭一条主链；点击某一点位 → 真实执行该函数 → 单步看到 入参(input)/出参(output)；
 * 整条线作为可投大屏的监视面板（全屏，点位逐个跑、逐个显示这一步做了什么）。
 *
 * 数据源：GET /api/feature-line（派生链）+ POST /api/function-run（点位单步真实执行，复用 traceExecChain）。
 */
import { getFeatureLine, functionRun, getFunctionExample, type FeatureLine, type FeatureLineNode, type FeatureLineOverviewItem } from './data/api';

const esc = (s: unknown): string => String(s === undefined || s === null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pretty = (v: unknown): string => {
  if (v === undefined) return '∅';
  try { const s = JSON.stringify(v, null, 1); return s.length > 400 ? s.slice(0, 400) + '…' : s; } catch { return String(v); }
};

/** 点位上运行一个函数 → 返回该步结果（真实执行/注明不支持或出错） */
async function runPoint(feature: string, node: FeatureLineNode, projectDir: string | null | undefined, input: string): Promise<string> {
  try {
    let parsed: unknown;
    if (input !== undefined && input.trim() !== '') {
      try { parsed = JSON.parse(input); } catch { parsed = input; } // 入参：JSON 或纯文本
    }
    const r = await functionRun(feature, node.id, parsed, projectDir);
    const st = r.steps[0];
    if (!st) return '<div class="fl-empty">无执行结果</div>';
    const kind =
      st.status === 'ok' ? `<span class="fl-tag fl-ok">真实执行</span>`
      : st.status === 'unsupported' ? `<span class="fl-tag fl-nosup">无法执行</span>`
      : `<span class="fl-tag fl-err">出错</span>`;
    const io = `<div class="fl-io"><span class="fl-iolab">入参</span><pre class="fl-val">${esc(pretty(st.in_value))}</pre></div>` +
      `<div class="fl-io"><span class="fl-iolab">出参</span><pre class="fl-val">${esc(pretty(st.out_value))}</pre></div>`;
    const note = st.note ? `<div class="fl-note">${esc(st.note)}</div>` : '';
    return `<div class="fl-run">${kind}${io}${note}</div>`;
  } catch (e: any) {
    return `<div class="fl-run"><span class="fl-tag fl-err">出错</span><div class="fl-note">${esc(e?.message || String(e))}</div></div>`;
  }
}

/** 渲染链为一条竖直点位线路。点位正文留空，运行结果由 runbtn 事件填充。 */
function renderChain(line: FeatureLine): string {
  const nodes = line.chain.map((n, i) => {
    const isEntry = line.entry?.id === n.id;
    return `<div class="fl-pt" data-pt="${esc(n.id)}">
      <div class="fl-pt-head">
        <span class="fl-pt-idx">${i + 1}</span>
        <span class="fl-pt-name">${esc(n.name)}</span>
        ${isEntry ? '<span class="fl-tag fl-ok">入口</span>' : ''}
        <span class="fl-pt-loc">${esc(n.file)}:${n.line}</span>
      </div>
      ${n.doc ? `<div class="fl-pt-doc">💬 ${esc(n.doc)}</div>` : ''}
      ${n.signature ? `<div class="fl-pt-sig">${esc(n.signature)}</div>` : ''}
      <div class="fl-pt-ctl">
        <input class="fl-in" placeholder="入参（JSON 或文本）" spellcheck="false">
        <button class="fl-runbtn">▶ 运行这点</button>
        <span class="fl-pt-out"></span>
      </div>
    </div>`;
  });
  const flow = nodes.join('<div class="fl-flow">↓</div>');
  return `<div class="fl-header"><span class="fl-title">功能线 · ${esc(line.feature)}</span><span class="fl-sub">入口 ${esc(line.entry?.name ?? '—')} · ${line.chain.length} 点位</span>${line.note ? `<span class="fl-sub">${esc(line.note)}</span>` : ''}</div>
    <div class="fl-board">${flow}</div>`;
}

/** 打开功能线大屏面板 */
export async function openFnLine(container: HTMLElement, opts: { feature?: string | null; projectDir?: string | null }): Promise<void> {
  const feature = opts.feature;
  container.innerHTML = '<div class="fl-loading">正在加载功能线…</div>';
  if (!feature) {
    container.innerHTML = '<div class="fl-empty">未指定 feature，无法生成功能线。</div>';
    return;
  }
  try {
    const ov = await getFeatureLine(feature, opts.projectDir);
    if (!ov.ok) throw new Error('功能线不可用');
    const overview: FeatureLineOverviewItem[] = ov.features ?? [];
    if (overview.length === 0) {
      container.innerHTML = '<div class="fl-empty">该项目暂无可生成功能线的功能数据。</div>';
      return;
    }
    // 功能选择器 + 链容器
    const sel = `<div class="fl-bar">
      <label class="fl-bar-lab">功能</label>
      <select class="fl-feat">${overview.map((f) => `<option value="${esc(f.feature)}">${esc(f.feature)} · 入口 ${esc(f.entry)} · ${f.steps} 步</option>`).join('')}</select>
      <span class="fl-bar-tip">点一个点位 → 真实执行该函数，看入参/出参；整线即大屏监测面板。</span>
    </div>`;
    const board = `<div class="fl-line"></div>`;
    container.innerHTML = `<div class="fl">${sel}${board}</div>`;
    const lineEl = container.querySelector<HTMLElement>('.fl-line')!;
    const featSel = container.querySelector<HTMLSelectElement>('.fl-feat')!;

    const loadLine = async (target: string): Promise<void> => {
      lineEl.innerHTML = '<div class="fl-loading">加载主链…</div>';
      const r = await getFeatureLine(feature, opts.projectDir, target);
      const line = r.line;
      if (!line) { lineEl.innerHTML = '<div class="fl-empty">无该功能线。</div>'; return; }
      lineEl.innerHTML = renderChain(line);
      // 给每个点位预填"基础示例入参"（按签名生成，免手工拼 JSON）
      void (async () => {
        const ins = [...lineEl.querySelectorAll<HTMLElement>('.fl-pt')];
        await Promise.all(ins.map(async (pt) => {
          const inp = pt.querySelector<HTMLInputElement>('.fl-in');
          const nodeId = pt.dataset.pt;
          if (!inp || !nodeId || inp.value.trim() !== '') return;
          try {
            const ex = await getFunctionExample(feature, nodeId, opts.projectDir);
            const hasParams = Object.keys(ex.example).length > 0;
            inp.placeholder = hasParams ? '示例已填，可改' : `无参可填 · ${ex.preview.slice(0, 40)}`;
            if (hasParams) inp.value = ex.preview.length < 400 ? ex.preview : JSON.stringify(ex.example);
          } catch { /* 示例不可用则留空 */ }
        }));
      })();
      lineEl.querySelectorAll<HTMLElement>('.fl-runbtn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pt = btn.closest<HTMLElement>('.fl-pt');
          const out = pt?.querySelector<HTMLElement>('.fl-pt-out');
          if (!pt || !out) return;
          const id = pt.dataset.pt ?? '';
          const node = (line.chain ?? []).find((n) => n.id === id);
          if (!node) return;
          void runPoint(feature, node, opts.projectDir, pt.querySelector<HTMLInputElement>('.fl-in')?.value ?? '').then((h) => { out.innerHTML = h; });
        });
      });
    };
    featSel.addEventListener('change', () => void loadLine(featSel.value));
    await loadLine(featSel.value);
  } catch (e: any) {
    container.innerHTML = `<div class="fl-empty">功能线加载失败：${esc(e?.message || String(e))}</div>`;
  }
}