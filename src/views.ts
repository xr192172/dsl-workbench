/* ============================================================
   views —— 左侧导航子视图的渲染积木（版本历史 / 问题清单 / DSL 源码 / 同步记录）
   · 纯渲染：只吃数据、吐 HTML + 绑定，不持有状态
   · 契约：入参 SubViewContext（由胶水层 main.ts 组装），含版本栈与同步日志
   ============================================================ */
import type { IRView } from './ir/types';
import type { Registry, RegistryIssue, Consumer } from './registry';
import { buildRegistry } from './registry';
import type { Probe } from './probe';
import { isResidual, RESIDUAL_THRESHOLD } from './probe';
import type { ContractEntry } from './contract';
import { diffContract } from './contract';
import type { DSLValidation } from './validation';

export type SubViewTab = 'sandbox' | 'history' | 'issues' | 'source' | 'sync' | 'probe' | 'contract';

export interface VersionEntry {
  name: string;          // v1 / v2 ...
  time: string;          // 展示用时间
  ts: number;
  source: 'baseline' | 'finalize' | 'ai';
  nodeCount: number;     // 含子图的节点总数
  viewCount: number;     // 视图数（顶层 + 子图）
  changes: string[];     // 变更说明（真实 sourceOverrides / 事件驱动的变更）
  contract?: ContractEntry[];  // 定稿时点的运行时契约快照（用于版本间差异对比）
}

export interface SyncEntry {
  id: string;
  time: string;
  ts: number;
  kind: 'finalize' | 'ai' | 'source-add' | 'source-remove' | 'source-reset' | 'issue' | 'data' | 'probe-add' | 'probe-run' | 'probe-remove' | 'probe-residual' | 'contract';
  icon: string;
  text: string;
}

export interface SubViewContext {
  projectTitle: string;
  view: IRView;          // 当前视图（source 视图展示它）
  reg: Registry;         // 当前视图注册表
  sourceOverrides: Map<string, Consumer[]>;
  versions: VersionEntry[];
  log: SyncEntry[];
  probes: Probe[];       // 卡片局部埋点台账
  contract: ContractEntry[];  // 运行时契约台账（静态基线 + 探针观测回写）
  validation?: DSLValidation | null;  // 阶段 B · P0：DSL 校验结果（问题清单置顶 schema 错误）
  rawDsl?: unknown;  // 阶段 B · P1：当前已应用的原始 DSL（源码页签预览沙盘编辑）
}

/* ================= 工具 ================= */
function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;');
}
// 展开整棵视图树（顶层 + 所有子图），用于统计与问题聚合
function allViews(root: IRView): { view: IRView; depth: number }[] {
  const out: { view: IRView; depth: number }[] = [];
  const walk = (v: IRView, d: number) => {
    out.push({ view: v, depth: d });
    v.nodes.forEach((n) => { if (n.children) walk(n.children, d + 1); });
  };
  walk(root, 0);
  return out;
}
export function countNodes(root: IRView): number {
  let c = 0;
  const walk = (v: IRView) => {
    c += v.nodes.length;
    v.nodes.forEach((n) => { if (n.children) walk(n.children); });
  };
  walk(root);
  return c;
}

/* ================= 问题清单 ================= */
interface AggIssue { tag: string; tagCls: string; title: string; desc: string; node?: string; severe: boolean }
function collectIssues(root: IRView, probes: Probe[] = [], contract: ContractEntry[] = [], validation?: DSLValidation | null): AggIssue[] {
  const out: AggIssue[] = [];
  // 最顶置：阶段 B · P0 浏览器 DSL 校验（schema / 语义锚定 / reasoning）。DSL 本身不干净，
  // 是一切结构问题的源头，必须第一个被看见。画布已当场标红对应节点/边。
  (validation?.issues || []).forEach((i) => {
    const target = i.nodeId ? (i.edgeId ? `边 ${i.edgeId}（节点 ${i.nodeId}）` : `节点 ${i.nodeId}`) : (i.edgeId ? `边 ${i.edgeId}` : '');
    out.push({
      tag: 'DSL 校验', tagCls: 'dslw-badge-danger', severe: true,
      node: target || undefined,
      title: i.msg,
      desc: `${i.keyword ? `锚点：${i.keyword} · ` : ''}来自原始 DSL 的 schema / 语义校验，画布已标红${target ? `「${target}」` : '相关元素'}。修复 DSL 后即自动消隐。`,
    });
  });
  // 顶置：运行时疑似 bug（异常哨兵）。探针从契约观测到 unexpected，就要第一时间被看见且标红
  contract.forEach((c) => {
    const bugs = c.events.filter((e) => e.severity === 'unexpected');
    if (!bugs.length) return;
    const e = bugs[0];
    out.unshift({
      tag: '疑似 bug', tagCls: 'dslw-badge-danger', severe: true, node: c.label,
      title: `运行时契约标记「${c.label}」轨迹异常（疑似 bug）`,
      desc: `${c.evidence > 0 ? `探针观测回写 · ${c.evidence} 次证据 · ` : '静态基线 · '}轨迹 ${e.outcome === 'panic' ? 'panic' : e.errorCode || e.outcome} — ${e.label || '疑似 bug'}。到「运行时契约」查看完整轨迹。`,
    });
  });
  allViews(root).forEach(({ view }) => {
    // 注册表校验问题（悬空 / 重名 / 无产出者）
    buildRegistry(view).issues.forEach((i: RegistryIssue) => out.push({
      tag: i.tag, tagCls: i.tagCls, title: i.title, desc: i.desc, severe: i.tag === '悬空',
    }));
    // 节点注记问题（annotations）
    view.nodes.forEach((n) => {
      const nodeLabel = n.label || n.id;
      (n.panel?.issues || []).forEach((iss) => out.push({
        tag: iss.tag || '注记', tagCls: iss.tagCls || 'dslw-badge-warn',
        title: iss.title, desc: iss.desc, node: nodeLabel, severe: !!iss.severe,
      }));
    });
  });
  // 残留探针（疑似 LLM 忘拔）：呼应"只报告偏差、不自动改"
  probes.filter(isResidual).forEach((p) => out.push({
    tag: '残留探针', tagCls: 'dslw-badge-warn',
    title: `探针「${p.nodeLabel}」已观测 ${p.runs} 次仍未拔除`,
    desc: `超过 ${RESIDUAL_THRESHOLD} 次运行阈值，疑似埋点被遗忘。到「探针管理」批量收尾，或标记 one-shot 用完即拔。`,
    node: p.nodeLabel, severe: false,
  }));
  return out;
}
export function issuesCount(root: IRView, probes: Probe[] = [], contract: ContractEntry[] = [], validation?: DSLValidation | null): number {
  return collectIssues(root, probes, contract, validation).length;
}

/* ================= 版本历史 ================= */
function historyHtml(v: VersionEntry): string {
  const kindBadge = v.source === 'baseline'
    ? '<span class="dslw-badge dslw-badge-gray">基线</span>'
    : v.source === 'ai'
      ? '<span class="dslw-badge dslw-badge-info">AI 建议</span>'
      : '<span class="dslw-badge dslw-badge-dark">定稿</span>';
  const changes = v.changes.length
    ? `<div class="dslw-sv-vchanges">${v.changes.map((c) => `<span class="dslw-sv-vchange"><i data-lucide="dot"></i>${esc(c)}</span>`).join('')}</div>`
    : `<div class="dslw-sv-vnone">无结构变更（纯数据流/来源调整不含）</div>`;
  return `<details class="dslw-sv-ver" ${v.source === 'finalize' ? 'open' : ''}>
    <summary class="dslw-sv-verhead">
      <b>${esc(v.name)}</b>${kindBadge}
      <span class="dslw-sv-vstats">${v.viewCount} 视图 · ${v.nodeCount} 节点</span>
      <span class="dslw-sv-vtime">${esc(v.time)}</span>
    </summary>
    ${changes}
  </details>`;
}
export function historyHtmlAll(ctx: SubViewContext): string {
  if (!ctx.versions.length) return `<div class="dslw-empty">暂无版本记录</div>`;
  const snaps = ctx.versions.filter((v) => v.contract);
  const options = (pick: VersionEntry) => snaps
    .map((v) => `<option value="${v.ts}" ${v.ts === pick.ts ? 'selected' : ''}>${esc(v.name)} · ${v.source === 'baseline' ? '基线' : v.source === 'ai' ? 'AI' : '定稿'} · ${esc(v.time)}</option>`)
    .join('');
  const cmp = snaps.length >= 2
    ? `<div class="dslw-sv-cmp">
        <div class="dslw-sv-cmptitle"><i data-lucide="git-compare"></i>运行时契约 · 版本差异对比</div>
        <div class="dslw-sv-cmprow">
          <select class="dslw-sv-cmpselect" id="sv-cmp-a">${options(snaps[snaps.length - 2])}</select>
          <i data-lucide="arrow-right" class="dslw-sv-cmparrow"></i>
          <select class="dslw-sv-cmpselect" id="sv-cmp-b">${options(snaps[snaps.length - 1])}</select>
          <button class="dslw-sv-btn dslw-sv-cmpbtn" id="sv-cmp-btn"><i data-lucide="diff"></i>对比</button>
        </div>
        <div id="sv-cmp-out"><div class="dslw-sv-cmphint">选两个带契约快照的版本点「对比」，看这版新增/流失了哪些入出数据名、谁变成疑 bug、证据增删。</div></div>
      </div>`
    : snaps.length === 1
      ? `<div class="dslw-sv-cmp"><div class="dslw-sv-cmphint">已有 1 份契约快照（${esc(snaps[0].name)}）。<b>先给当前运行时契约定稿成新版本</b>，即可在版本历史里做两版契约差异对比。</div></div>`
      : '';
  const snapBtn = `<button class="dslw-sv-btn dslw-sv-snapbtn" id="sv-snap"><i data-lucide="camera"></i>快照当前运行时契约</button>`;
  return snapBtn + cmp + ctx.versions.map(historyHtml).join('');
}

/** 渲染两份契约快照的差异（放在版本历史里） */
export function contractDiffHtml(before: ContractEntry[], after: ContractEntry[]): string {
  const rows = diffContract(before, after);
  if (!rows.length) return `<div class="dslw-sv-cmphint">✓ 两版本运行时契约完全一致 —— 无入出数据名增减、无疑 bug 变化。</div>`;
  const changed = (arr: string[], sign: string, cls: string) => arr.length
    ? `<span class="dslw-cv-${cls}">${sign}${esc(arr.join('、'))}</span>`
    : '';
  const bugs = rows.filter((r) => r.bugNow).length;
  const head = `<div class="dslw-sv-stats">
    <div class="dslw-sv-stat"><b>${rows.length}</b>节点有变化</div>
    <div class="dslw-sv-stat"><b>${rows.reduce((s, r) => s + r.inputAdd.length + r.outputAdd.length, 0)}</b>数据名新增</div>
    <div class="dslw-sv-stat"><b>${rows.reduce((s, r) => s + r.inputRem.length + r.outputRem.length, 0)}</b>数据名流失</div>
    <div class="dslw-sv-stat"><b>${bugs}</b>版本末疑 bug</div>
  </div>`;
  const list = rows.map((r) => {
    const bugChg = r.bugBefore !== r.bugNow
      ? (r.bugNow ? `<span class="dslw-badge dslw-badge-danger">+疑bug</span>` : `<span class="dslw-badge dslw-badge-gray">−疑bug</span>`)
      : r.bugNow ? `<span class="dslw-badge dslw-badge-danger">疑bug</span>` : '';
    const apiChg = r.apiFrom !== r.apiTo
      ? `<div class="dslw-sv-idesc">接口 ${r.apiFrom ? esc(r.apiFrom) : '—'} → <b>${r.apiTo ? esc(r.apiTo) : '—'}</b></div>` : '';
    const bugCodes = r.addedBugCodes.length ? `<span class="dslw-badge dslw-badge-danger">新增异常 ${esc(r.addedBugCodes.join('、'))}</span>` : '';
    const evChg = r.evidenceBefore !== r.evidenceAfter
      ? `<span class="dslw-sv-cv-ev">观测证据 ${r.evidenceBefore} → ${r.evidenceAfter}</span>` : '';
    return `<div class="dslw-sv-issue">
      <div class="dslw-sv-ihead">
        <button class="dslw-sv-inode dslw-sv-inode-jump" data-node-jump="${r.nodeId}" data-node-label="${esc(r.label)}" title="一键跳回沙盘定位这张变化的卡"><i data-lucide="locate-fixed"></i>${esc(r.label)}</button>
        <span style="margin-left:auto;display:flex;gap:4px;flex-wrap:wrap;">${bugChg}${bugCodes}</span>
      </div>
      ${apiChg}
      <div class="dslw-sv-idesc">
        <span class="dslw-cv-lbl">入</span> ${changed(r.inputAdd, '+', 'add')} ${changed(r.inputRem, '−', 'rem') || '—'}
        <span class="dslw-cv-lbl">出</span> ${changed(r.outputAdd, '+', 'add')} ${changed(r.outputRem, '−', 'rem') || '—'}
      </div>
      ${evChg}
    </div>`;
  }).join('');
  return head + list;
}

/* ================= DSL 源码 ================= */
// 归一化为可 JSON 序列化的视图快照（去掉运行时无关字段）
function viewSnapshot(v: IRView): Record<string, unknown> {
  return {
    id: v.id, label: v.label, layout: v.layout,
    width: v.width, height: v.height,
    nodes: v.nodes.map((n) => ({
      id: n.id, label: n.label, role: n.role, type: n.type, layer: n.layer,
      status: n.status, x: n.x, y: n.y, w: n.w, h: n.h,
      accent: n.style?.accent,
      shapes: n.shapes, subViewCount: n.children?.nodes.length ?? 0,
    })),
    edges: v.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, label: e.label, kind: e.kind })),
  };
}
function sourceStats(ctx: SubViewContext): string {
  const vs = allViews(ctx.view);
  const flowEdges = vs.reduce((s, { view }) => s + view.edges.filter((e) => e.kind !== 'contains').length, 0);
  return `
    <div class="dslw-sv-stat"><b>${countNodes(ctx.view)}</b>节点</div>
    <div class="dslw-sv-stat"><b>${vs.length}</b>视图</div>
    <div class="dslw-sv-stat"><b>${flowEdges}</b>数据流边</div>
    <div class="dslw-sv-stat"><b>${ctx.reg.nameCount}</b>数据名</div>`;
}
export function sourceHtmlAll(ctx: SubViewContext): string {
  // 阶段 B · P1：DSL 预览沙盘 —— 直接编辑原始 DSL，边输边校验(仅预览)，「应用」才写画布。
  // 定位：真实 DSL 由后端从真实文件生成，本页签不是「手写 DSL」的工具，而是「改 DSL 看效果」的诊断沙盘。
  if (ctx.rawDsl === undefined) {
    // 无原始 DSL（罕见）时退化为 IR 归一化快照
    const json = JSON.stringify(viewSnapshot(ctx.view), null, 2);
    return `
      <div class="dslw-sv-stats">${sourceStats(ctx)}</div>
      <div class="dslw-sv-codetool">
        <span class="dslw-sv-codetitle"><i data-lucide="file-json"></i>IR 归一化快照 · ${esc(ctx.view.label || '当前视图')}</span>
        <button class="dslw-sv-btn" id="sv-copy"><i data-lucide="copy"></i>复制</button>
      </div>
      <pre class="dslw-sv-code">${esc(json)}</pre>`;
  }
  const text = JSON.stringify(ctx.rawDsl, null, 2);
  const issues = ctx.validation?.issues.length ?? 0;
  const valid = ctx.validation?.valid ?? true;
  return `
    <div class="dslw-sv-stats">${sourceStats(ctx)}</div>
    <div class="dslw-sv-codetool">
      <span class="dslw-sv-codetitle"><i data-lucide="code-2"></i>原始 DSL · 预览沙盘</span>
      <button class="dslw-sv-btn" id="sv-copy" title="复制原始 DSL 文本"><i data-lucide="copy"></i>复制</button>
      <button class="dslw-sv-btn" id="sv-reset" title="放弃编辑，恢复真实 DSL（来自后端/快照）"><i data-lucide="rotate-ccw"></i>重置</button>
      <button class="dslw-sv-btn primary" id="sv-apply" title="校验通过后写入画布（临时覆盖，不写真实文件）"><i data-lucide="play"></i>应用到画布</button>
    </div>
    <div class="dslw-sv-editstatus ${valid ? 'ok' : 'bad'}" id="sv-editstatus">
      <i data-lucide="${valid ? 'shield-check' : 'alert-triangle'}"></i>
      <span>${valid ? '当前 DSL 校验通过' : `当前 DSL 有 ${issues} 处问题`}</span>
      <span class="dslw-sv-editstatus-hint">编辑实时校验仅预览；「应用」才写画布</span>
    </div>
    <textarea class="dslw-sv-editor" id="sv-editor" spellcheck="false" aria-label="原始 DSL 编辑（预览沙盘）">${esc(text)}</textarea>`;
}

/* ================= 同步记录 ================= */
function syncIcon(k: SyncEntry['kind']): string {
  return k === 'finalize' ? 'shield-check'
    : k === 'ai' ? 'sparkles'
    : k === 'source-add' ? 'plug-zap'
    : k === 'source-remove' ? 'unplug'
    : k === 'source-reset' ? 'rotate-ccw'
    : k === 'data' ? 'database'
    : k === 'probe-add' ? 'scan'
    : k === 'probe-run' ? 'activity'
    : k === 'probe-remove' ? 'eye-off'
    : k === 'probe-residual' ? 'alert-triangle'
    : k === 'contract' ? 'file-diff'
    : 'message-square';
}
export function syncHtmlAll(ctx: SubViewContext): string {
  if (!ctx.log.length) return `<div class="dslw-empty">暂无同步记录 —— 接线来源、定稿同步、切换数据源都会记录在这里</div>`;
  return ctx.log.slice().reverse().map((e) => `
    <div class="dslw-sv-sync" data-kind="${e.kind}">
      <span class="dslw-sv-synci"><i data-lucide="${syncIcon(e.kind) || e.icon}"></i></span>
      <div class="dslw-sv-synct">${esc(e.text)}</div>
      <span class="dslw-sv-synctime">${esc(e.time)}</span>
    </div>`).join('');
}

/* ================= 运行时契约台账（活文档：静态基线 + 探针观测回写） ================= */
function contractHtmlAll(ctx: SubViewContext): string {
  if (!ctx.contract.length) return `<div class="dslw-empty">还没有运行时契约。</div>
    <div class="dslw-probe-lead">运行时契约把每张功能卡的<b>真实入/出数据名 + 观测轨迹</b>沉淀成台账：静态基线来自 DSL 运行时流，<b>探针每运行一次观测就自动回写一份证据</b>。卡片打开即见这张卡实时跑什么。</div>`;
  const learned = ctx.contract.filter((c) => c.evidence > 0).length;
  const abnormal = ctx.contract.filter((c) => c.events.some((e) => e.severity === 'unexpected' || e.outcome !== 'ok')).length;
  const stats = `<div class="dslw-sv-stats">
    <div class="dslw-sv-stat"><b>${ctx.contract.length}</b>运行时契约</div>
    <div class="dslw-sv-stat"><b>${learned}</b>观测回写</div>
    <div class="dslw-sv-stat"><b>${abnormal}</b>轨迹异常</div>
  </div>`;
  const rows = ctx.contract.map((c) => {
    const learnedCls = c.evidence > 0 ? (c.events.some((e) => e.severity === 'unexpected') ? 'dslw-badge-warn' : 'dslw-badge-brand') : 'dslw-badge-dark';
    const learnedTxt = c.evidence > 0 ? (c.events.some((e) => e.severity === 'unexpected') ? '观测·疑bug' : `回写·${c.evidence}证`) : '静态基线';
    const srcTxt = c.learnedBy === 'user' ? '手动回写' : c.learnedBy === 'llm' ? 'AI 回写' : '静态基线';
    const inTxt = c.input.join('、') || '—';
    const outTxt = c.output.join('、') || '—';
    const evLines = c.events.filter((e) => e.outcome !== 'ok').map((e) =>
      `<span class="dslw-sv-ievent ${e.outcome === 'panic' ? 'panic' : 'error'}">${e.outcome === 'panic' ? `✗ panic · ${esc(e.label || '')}` : `△ ${esc(e.errorCode || '')} · ${esc(e.label || '')}`}${e.severity === 'unexpected' ? ' · <b>疑似bug</b>' : ''}</span>`).join('');
    return `<div class="dslw-sv-issue">
      <div class="dslw-sv-ihead">
        <span class="dslw-badge ${learnedCls}">${learnedTxt}</span>
        <span class="dslw-sv-inode">${esc(c.label)}</span>
        <span class="dslw-sv-ititle" style="margin-left:auto;font-weight:400;font-size:11px;color:var(--dslw-muted-foreground)">${srcTxt}${c.updatedAtStr ? ' · ' + esc(c.updatedAtStr) : ''}</span>
      </div>
      ${c.api ? `<div class="dslw-sv-ititle"><code class="dslw-chip">${esc(c.api)}</code> 运行接口</div>` : ''}
      <div class="dslw-sv-idesc">入：${esc(inTxt)}　出：${esc(outTxt)}</div>
      ${evLines}
    </div>`;
  }).join('');
  return stats + rows;
}

/* ================= 头部 + 面板（积木层只负责数据，不碰导航切换） ================= */
export const subViewMeta: Record<Exclude<SubViewTab, 'sandbox'>, { title: string; icon: string; hint: string; tab: string }> = {
  history: { title: '版本历史', icon: 'history', hint: '定稿同步会产生新版本；当前项目基于真实 DSL 快照', tab: 'history' },
  issues: { title: '问题清单', icon: 'alert-circle', hint: '注册表两规则校验 + 节点注记 + 残留探针，跨全部子图层聚合', tab: 'issues' },
  source: { title: 'DSL 源码', icon: 'code-2', hint: '展示当前视图归一化（normalize）后的 IR 快照', tab: 'source' },
  sync: { title: '同步记录', icon: 'refresh-cw', hint: '来源接线 / 探针埋拔 / 运行时回写 / 定稿 / 数据源切换的实时时间线', tab: 'sync' },
  probe: { title: '探针管理', icon: 'scan', hint: '全项目埋点总台账：埋 → 运行观测 → 拔除/残留自检（LLM 忘拔的兜底底账）', tab: 'probe' },
  contract: { title: '运行时契约', icon: 'file-diff', hint: '每张卡的实时入/出数据名 + 观测轨迹（静态基线 + 探针自动回写，活文档）', tab: 'contract' },
};
export function headerHtml(tab: Exclude<SubViewTab, 'sandbox'>, ctx: SubViewContext): string {
  const meta = subViewMeta[tab];
  return `
    <div class="dslw-sv-head">
      <i data-lucide="${meta.icon}"></i>
      <div>
        <div class="dslw-sv-title">${meta.title}<span class="dslw-sv-proj">${esc(ctx.projectTitle)}</span></div>
        <div class="dslw-sv-hint">${meta.hint}</div>
      </div>
    </div>`;
}
export function renderSubview(tab: SubViewTab, ctx: SubViewContext): string {
  let body = '';
  if (tab === 'history') body = historyHtmlAll(ctx);
  else if (tab === 'issues') {
    const list = collectIssues(ctx.view, ctx.probes, ctx.contract, ctx.validation);
    body = list.length
      ? `<div class="dslw-sv-count">共 <b>${list.length}</b> 项待处理</div>` + list.map((i) => `
        <div class="dslw-sv-issue ${i.severe ? 'severe' : ''}">
          <div class="dslw-sv-ihead"><span class="dslw-badge ${esc(i.tagCls)}">${esc(i.tag)}</span>${i.node ? `<span class="dslw-sv-inode">${esc(i.node)}</span>` : ''}</div>
          <div class="dslw-sv-ititle">${esc(i.title)}</div>
          <div class="dslw-sv-idesc">${esc(i.desc)}</div>
        </div>`).join('')
      : `<div class="dslw-empty">✓ 未发现结构问题 —— 注册表两条规则校验通过，无节点注记</div>`;
  }
  else if (tab === 'source') body = sourceHtmlAll(ctx);
  else if (tab === 'probe') body = probeHtmlAll(ctx);
  else if (tab === 'contract') body = contractHtmlAll(ctx);
  else body = syncHtmlAll(ctx);
  return `${headerHtml(tab as Exclude<SubViewTab, 'sandbox'>, ctx)}<div class="dslw-sv-body">${body}</div>`;
}

/* ================= 探针管理（卡片局部埋点台账） ================= */
function probeHtmlAll(ctx: SubViewContext): string {
  if (!ctx.probes.length) return `<div class="dslw-empty">还没有埋任何探针。</div>
    <div class="dslw-probe-lead">在沙盘上<b>点选一张功能卡</b> → 卡上出现「埋探针」按钮，或进右侧面板挂局部探针。埋点只观测这一张卡的入/出数据名，超 ${RESIDUAL_THRESHOLD} 次运行未拔会进问题清单提醒收尾。</div>`;
  const residuals = ctx.probes.filter(isResidual);
  const stats = `<div class="dslw-sv-stats">
    <div class="dslw-sv-stat"><b>${ctx.probes.length}</b>探针</div>
    <div class="dslw-sv-stat"><b>${residuals.length}</b>待拔除</div>
    <div class="dslw-sv-stat"><b>${ctx.probes.reduce((s, p) => s + p.runs, 0)}</b>总观测</div>
  </div>`;
  const rows = ctx.probes.map((probe) => {
    const residual = isResidual(probe);
    const obs = probe.observed
      ? `<div class="dslw-sv-idesc">入：${probe.observed.input.join('、') || '—'}　出：${probe.observed.output.join('、') || '—'}</div>`
      : `<div class="dslw-sv-idesc">尚未运行观测 —— 点「运行观测」看这一张卡的数据名流量</div>`;
    const ev = probe.lastEvent;
    const evHtml = ev
      ? `<div class="dslw-sv-ievent ${ev.outcome === 'panic' ? 'panic' : ev.outcome === 'error' ? 'error' : 'ok'}">事件：
          ${ev.outcome === 'ok' ? `<span>✓ ${esc(ev.label || '正常')}</span>`
            : ev.outcome === 'panic' ? `<span>✗ panic · ${esc(ev.label || '')}</span>`
            : `<span>△ ${esc(ev.errorCode || '')} · ${esc(ev.label || '')}</span>`}
          ${ev.severity === 'unexpected' ? '<span class="dslw-badge dslw-badge-warn">疑似 bug</span>' : ''}
        </div>`
      : '';
    return `<div class="dslw-sv-issue ${residual ? 'severe' : ''}" style="${residual ? 'border-left-color:var(--dslw-warning);' : ''}">
      <div class="dslw-sv-ihead">
        <span class="dslw-badge ${residual ? 'dslw-badge-warn' : 'dslw-badge-dark'}">${residual ? '残留 · 待拔' : '运行中'}</span>
        <span class="dslw-sv-inode">${esc(probe.nodeLabel)}</span>
        <span class="dslw-sv-ititle" style="margin-left:auto;font-weight:400;font-size:11px;color:var(--dslw-muted-foreground)">${probe.addedBy === 'llm' ? 'AI 埋设' : '手动埋设'} · ${esc(probe.addedAtStr)}</span>
      </div>
      <div class="dslw-sv-ititle">观测 <b style="color:${residual ? 'var(--dslw-warning-text)' : 'var(--dslw-brand)'}">${probe.runs}</b> 次${residual ? '<span style="color:var(--dslw-warning-text)">（超阈值，疑似忘拔）</span>' : ''}</div>
      ${obs}
      ${evHtml}
      <div class="dslw-probe-acts">
        <button class="dslw-sv-btn" data-probe-run="${probe.id}"><i data-lucide="play"></i>运行观测</button>
        <button class="dslw-sv-btn" data-probe-remove="${probe.id}"><i data-lucide="eye-off"></i>拔除</button>
      </div>
    </div>`;
  }).join('');
  const batchBtn = residuals.length > 0
    ? `<button class="dslw-sv-btn dslw-batch-clean" data-probe-remove-residual><i data-lucide="broom"></i>一键拔除全部残留<small>（${residuals.length}）</small></button>`
    : `<div class="dslw-sv-idesc" style="margin-top:6px;">✓ 无残留探针 —— 埋点均已在阈值内收尾</div>`;
  return stats + batchBtn + rows;
}