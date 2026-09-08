/**
 * fn_line —— 功能线「大屏点位」视图（只读，自研薄渲染）。
 *
 * 愿景：每个功能搭一条主链；点击某一点位 → 真实执行该函数 → 单步看到 入参(input)/出参(output)；
 * 整条线作为可投大屏的监视面板（全屏，点位逐个跑、逐个显示这一步做了什么）。
 *
 * 数据源：GET /api/feature-line（派生链）+ POST /api/function-run（点位单步真实执行，复用 traceExecChain）
 *        + POST /api/chain-exec（整条链一键真实执行：把主链函数级 id 一次提交，后端按步骤逐个执行，
 *          上一步出参自动作为下一步入参，如实标 ✓/✗/△）。
 */
import { getFeatureLine, functionRun, getFunctionExample, chainExec, type FeatureLine, type FeatureLineNode, type FeatureLineOverviewItem, type TraceStep, type ChainStepSpec } from './data/api';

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

/** 整条链一键演示结果 → 步骤卡片串（每步对应原链某点位，显示 func/位置/状态/入出参/note；
 *  步间用 ↓ 连接，直观体现"上一步出参 = 下一步入参"）。 */
function chainDemoHtml(line: FeatureLine, steps: TraceStep[]): string {
  const byId = new Map((line.chain ?? []).map((n) => [n.id, n]));
  const okN = steps.filter((s) => s.status === 'ok').length;
  const errN = steps.filter((s) => s.status === 'error').length;
  const unsN = steps.length - okN - errN;
  const cards = steps.map((s, i) => {
    const pt = byId.get(s.node_id);
    const loc = pt ? `${pt.file}:${pt.line}` : s.func_name;
    const cls = s.status === 'ok' ? 'fl-ok' : s.status === 'error' ? 'fl-err' : 'fl-nosup';
    const icon = s.status === 'ok' ? '真实执行' : s.status === 'error' ? '出错' : '无法执行';
    const io =
      `<div class="fl-io"><span class="fl-iolab">入参</span><pre class="fl-val">${esc(pretty(s.in_value))}</pre></div>` +
      `<div class="fl-io"><span class="fl-iolab">出参</span><pre class="fl-val">${esc(pretty(s.out_value))}</pre></div>`;
    const note = s.note ? `<div class="fl-note">${esc(s.note)}</div>` : '';
    return `<div class="fl-pt">
      <div class="fl-pt-head">
        <span class="fl-pt-idx">${i + 1}</span>
        <span class="fl-pt-name">${esc(s.func_name)}</span>
        <span class="fl-tag ${cls}">${icon}</span>
        <span class="fl-pt-loc">${esc(loc)}</span>
      </div>
      <div class="fl-run">${io}${note}</div>
    </div>`;
  });
  const head = `<div class="fl-header"><span class="fl-title">沿链一键演示 · ${esc(line.feature)}</span>` +
    `<span class="fl-sub">${steps.length} 步 · ✓${okN}${errN ? ` · ✗${errN}` : ''}${unsN ? ` · △${unsN}` : ''} · 上一步出参自动作为下一步入参</span></div>`;
  return `${head}<div class="fl-board">${cards.join('<div class="fl-flow">↓</div>')}</div>`;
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
      <input class="fl-chain-in" placeholder="链头入参（JSON 或文本，空=无参）" spellcheck="false">
      <button class="fl-chainbtn">▶ 沿链一键演示</button>
      <span class="fl-bar-tip">序列：✔喂链头入参 → 按 detail 步骤逐个真实执行，上一步出参自动作为下一步入参。也可点单点位看单步。</span>
    </div>`;
    const board = `<div class="fl-line"></div>`;
    container.innerHTML = `<div class="fl">${sel}${board}</div>`;
    const lineEl = container.querySelector<HTMLElement>('.fl-line')!;
    const featSel = container.querySelector<HTMLSelectElement>('.fl-feat')!;
    const chainIn = container.querySelector<HTMLInputElement>('.fl-chain-in')!;
    const chainBtn = container.querySelector<HTMLButtonElement>('.fl-chainbtn')!;
    let lastLine: FeatureLine | undefined;

    /** 沿链一键演示：把功能线整条链（函数级 id）一次提交，后端按步骤逐个真实执行，上一步出参自动作为下一步入参 */
    const runChain = async (l: FeatureLine): Promise<void> => {
      const chainEl = lineEl.querySelector<HTMLElement>('.fl-chain');
      if (!chainEl || !l.entry) { lineEl.insertAdjacentHTML('beforeend', '<div class="fl-empty">沿链演示不可用：主链为空。</div>'); return; }
      if (!l.chain.length) { chainEl.innerHTML = '<div class="fl-empty">主链无步骤可执行。</div>'; return; }
      const raw = chainIn.value.trim();
      let parsed: unknown;
      if (raw !== '') { try { parsed = JSON.parse(raw); } catch { parsed = raw; } }
      const steps = l.chain.map((n): ChainStepSpec => ({
        id: n.id,
        func: n.name,
        file: n.file.replace(/\\/g, '/'),
      }));
      chainBtn.disabled = true;
      chainEl.innerHTML = '<div class="fl-loading">正在沿链逐个真实执行…</div>';
      try {
        const { steps: results } = await chainExec(feature, steps, parsed, opts.projectDir);
        if (!results.length) { chainEl.innerHTML = '<div class="fl-empty">无可执行步骤（源文件不可解析或无纯函数子集）。</div>'; return; }
        chainEl.innerHTML = chainDemoHtml(l, results);
      } catch (e: any) {
        chainEl.innerHTML = `<div class="fl-empty">沿链演示失败：${esc(e?.message || String(e))}</div>`;
      } finally {
        chainBtn.disabled = false;
      }
    };

    const loadLine = async (target: string): Promise<void> => {
      lineEl.innerHTML = '<div class="fl-loading">加载主链…</div>';
      const r = await getFeatureLine(feature, opts.projectDir, target);
      const line = r.line;
      if (!line) { lineEl.innerHTML = '<div class="fl-empty">无该功能线。</div>'; return; }
      lastLine = line;
      lineEl.innerHTML = renderChain(line);
      lineEl.insertAdjacentHTML('beforeend', '<div class="fl-chain"><div class="fl-empty">点「▶ 沿链一键演示」：整条链按 detail 步骤逐个真实执行，上一步出参自动作为下一步入参。</div></div>');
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
    chainBtn.addEventListener('click', () => { if (lastLine) void runChain(lastLine); });
    await loadLine(featSel.value);
  } catch (e: any) {
    container.innerHTML = `<div class="fl-empty">功能线加载失败：${esc(e?.message || String(e))}</div>`;
  }
}