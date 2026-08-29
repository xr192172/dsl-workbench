/* ============================================================
   阶段 C · 批注层（Annotation Overlay）
   在现有画布世界层（#canvas-world）上叠加一个 SVG 覆盖层，提供手绘批注工具：
   选择 / 抓手 / 箭头 / 圈注 / 便签 / 文本。
   · 马克笔已并入便签：便签工具「单击=纯标签，拖拽=圈选+标签」，一套动作一个批注。
   · 数据模型：DSL 顶层 canvas_notes 数组，坐标 = 世界坐标（world px），随 world transform 缩放平移
   · 持久化：真实后端 GET/POST /api/canvas-notes（防抖 800ms）；离线仅内存不落盘
   · 交互隔离：批注模式关闭时覆盖层 pointer-events:none，原画布（拖节点/平移/选中/下钻）完全不受影响
   · 状态锚定：批注按「当前 diagram 坐标系」存储，跨子图不重排（坐标非连续，属阶段 C 已知边界，
     后续阶段再锚定到数据名/节点 id）
   ============================================================ */
import { createIcons, icons as lucideIcons } from 'lucide';
import { API_BASE } from './data/api';

export type NoteType = 'highlight' | 'arrow' | 'oval' | 'sticky' | 'text';

export interface AnnotationNote {
  id: string;
  type: NoteType;
  groupId?: string;         // 批注套 ID：一次批注层会话（开启→关闭）内创建的图元共享一套，一套=一个批注
  /** 节点锚定：批注随锚定节点移动/重排而跟随（ox/oy = 基准点相对节点左上角的偏移）。缺省=绝对坐标 */
  anchor?: { nodeId: string; ox: number; oy: number };
  points?: number[][];        // highlight 自由笔迹 / arrow 首尾点 / oval [中心,边缘]
  x?: number; y?: number;     // sticky / text 锚点
  w?: number; h?: number;     // sticky / text 盒尺寸（世界 px）
  text?: string;
  color?: string;
  strokeWidth?: number;
  created?: string;
  /** 批注处理状态：open=待处理（默认）/ done=已处理 / rejected=已驳回。一套批注共享一套状态 */
  status?: 'open' | 'done' | 'rejected';
}

export type NoteTool = 'off' | 'select' | 'hand' | 'highlight' | 'arrow' | 'oval' | 'sticky' | 'text';

export interface AnnoHost {
  /** 主画布状态（引用，批注层直接复用缩放/平移；不拷贝避免两处状态漂移） */
  state: { zoom: number; panX: number; panY: number };
  viewport: HTMLElement;
  world: HTMLElement;
  canvas: HTMLElement;
  nodesLayer: HTMLElement;
  /** 当前真实 feature 名（真实后端时非 null；离线为 null → 仅内存） */
  feature: () => string | null;
  /** 查询节点左上角世界坐标（当前视图内；不在视图返回 undefined） */
  nodePos?: (id: string) => { x: number; y: number } | undefined;
  /** 命中检测：世界坐标落在哪个节点矩形内（返回 nodeId；空白返回 undefined） */
  hitNode?: (wx: number, wy: number) => string | undefined;
  /** 节点人类可读名（选中锚定批注时 ctx 展示） */
  nodeLabel?: (id: string) => string;
  /** 平移时同步主画布 transform（复用 main.ts applyTransform） */
  applyTransform: () => void;
  toast?: (msg: string, icon?: string) => void;
}

const DEFAULT_COLORS: Record<NoteType, string> = {
  highlight: '#fbbf24', arrow: '#ef4444', oval: '#ef4444', sticky: '#fde68a', text: '#1e293b',
};
const PALETTE = ['#fbbf24', '#ef4444', '#3b82f6', '#10b981', '#a855f7'];

/** 颜色加深（用于高亮笔双层笔触的内芯） */
function darken(hex: string, f: number): string {
  const m = hex.replace('#', '');
  const v = (m.length === 3 ? m.split('').map((x) => x + x).join('') : m).slice(0, 6);
  const num = parseInt(v, 16);
  if (Number.isNaN(num)) return hex;
  const r = Math.round(((num >> 16) & 255) * (1 - f));
  const g = Math.round(((num >> 8) & 255) * (1 - f));
  const b = Math.round((num & 255) * (1 - f));
  return `rgb(${r},${g},${b})`;
}

/** 便签微旋转：按 id 稳定散列，-1.8°..1.8°，重渲染/重载后不跳 */
function stableRot(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return ((h % 5) - 2) * 0.9;
}

let host: AnnoHost;
let svg: SVGSVGElement;
let toolbarEl: HTMLElement;
let ctxEl: HTMLElement;
let active = false;                                   // 批注模式总开关
let tool: NoteTool = 'select';
let color = PALETTE[0];
let notes: AnnotationNote[] = [];
let currentGroupId: string | null = null;             // 进行中的批注套（开启批注层时新建，退出时结束）
let selectedId: string | null = null;
let selectedGroup: string | null = null;              // 当前选中批注套（null=单元素/无组）
let editingId: string | null = null;
let editingBox: HTMLTextAreaElement | null = null;
let tipEl: HTMLDivElement | null = null;              // 悬停提示（跟随鼠标）
let saveTimer: number | null = null;
let drawing: { type: 'highlight' | 'arrow' | 'oval'; noteId: string; points: number[][] } | null = null;
// 便签手势：单击=纯标签；拖拽=圈选+标签（画一个圈，自动附带一张便签，同属一套）
let stickyGest: { start: [number, number]; pts: number[][]; moved: boolean } | null = null;
let drag: {
  id: string; group: string | null;
  offX: number; offY: number; anchorX: number; anchorY: number;
  start: Record<string, { x?: number; y?: number; pts?: number[][] }>;
} | null = null;
let pan: { startX: number; startY: number; startPanX: number; startPanY: number; moved: boolean } | null = null;
let draft: SVGElement | null = null;

const TYPE_NAME: Record<NoteType, string> = { highlight: '高亮笔', arrow: '箭头', oval: '圈注', sticky: '便签', text: '文本' };

const uid = () =>
  'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const safeId = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');
const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;');

/* ---------------- 坐标换算：屏幕(client) ↔ 世界(world) ---------------- */
function toWorld(e: PointerEvent): [number, number] {
  const r = host.viewport.getBoundingClientRect();
  return [
    (e.clientX - r.left - host.state.panX) / host.state.zoom,
    (e.clientY - r.top - host.state.panY) / host.state.zoom,
  ];
}
function worldToCanvas(x: number, y: number): [number, number] {
  return [x * host.state.zoom + host.state.panX, y * host.state.zoom + host.state.panY];
}

function polylineD(pts: number[][]): string {
  if (!pts.length) return '';
  return 'M' + pts.map((p) => `${p[0]},${p[1]}`).join(' L');
}

/* ---------------- 批注状态（open/done/rejected） ---------------- */
const STATUS_META: Record<string, { label: string; glyph: string; color: string }> = {
  open: { label: '待处理', glyph: '', color: '' },
  done: { label: '已处理', glyph: '✓', color: '#10b981' },
  rejected: { label: '已驳回', glyph: '✕', color: '#94a3b8' },
};
function statusOf(n: AnnotationNote | undefined): 'open' | 'done' | 'rejected' {
  return n?.status ?? 'open';
}
/** 状态徽标 SVG：非 open 时在批注角落画圆形角标（✓已处理 / ✕已驳回）。位置：sticky/text 用盒右上角，其余用起点旁 */
function statusBadgeSvg(n: AnnotationNote): string {
  const m = STATUS_META[statusOf(n)];
  if (!m.glyph) return '';
  const box = n.type === 'sticky' || n.type === 'text';
  const [bx, by] = box ? [(n.x ?? 0) + (n.w ?? 160), n.y ?? 0] : [n.points?.[0]?.[0] ?? n.x ?? 0, n.points?.[0]?.[1] ?? n.y ?? 0];
  const x = box ? bx - 12 : bx + 8;
  const y = box ? by + 8 : by - 8;
  return `<g class="note-status" data-status="${statusOf(n)}">` +
    `<circle cx="${x}" cy="${y}" r="11" fill="${m.color}" stroke="#ffffff" stroke-width="2.5"/>` +
    `<text x="${x}" y="${y + 4}" text-anchor="middle" dominant-baseline="middle" font-size="13" font-weight="700" fill="#ffffff">${m.glyph}</text>` +
    `</g>`;
}

/* ---------------- 渲染 ---------------- */
function markerDefsHtml(): string {
  const cols = new Set<string>([
    ...PALETTE,
    color,
    ...notes.filter((n) => n.type === 'arrow').map((n) => n.color || DEFAULT_COLORS.arrow),
  ]);
  const hlCols = new Set<string>([
    ...notes.filter((n) => n.type === 'highlight').map((n) => n.color || DEFAULT_COLORS.highlight),
  ]);
  let s = '<defs>';
  cols.forEach((c) => {
    const id = safeId(c);
    s += `<marker id="note-arrowhead-${id}" markerWidth="11" markerHeight="11" refX="9" refY="5.5" orient="auto">` +
      `<path d="M0,0 L11,5.5 L0,11 Z" fill="${c}"/></marker>`;
  });
  // 高亮笔斜刷纹理：45° 平行斜纹 pattern（随 world transform 缩放，保持画布质感）
  hlCols.forEach((c) => {
    const id = safeId(c);
    s += `<pattern id="note-hatch-${id}" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
      `<line x1="0" y1="0" x2="0" y2="7" stroke="${c}" stroke-width="2.1" opacity="0.55"/></pattern>`;
  });
  s += '</defs>';
  return s;
}

function noteSvg(n: AnnotationNote): string {
  const sel = n.id === selectedId || (!!n.groupId && n.groupId === selectedGroup) ? ' is-sel' : '';
  const c = n.color || DEFAULT_COLORS[n.type];
  if (n.type === 'highlight') {
    const d = polylineD(n.points || []);
    const sw = n.strokeWidth ?? 12;
    const core = darken(c, 0.38);
    return `<g class="note${sel}" data-nid="${n.id}" data-type="highlight">` +
      `<path class="note-hit" d="${d}" stroke="transparent" stroke-width="${sw + 16}" fill="none"/>` +
      `<path class="note-highlight" d="${d}" stroke="${c}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>` +
      `<path class="note-highlight-hatch" d="${d}" stroke="url(#note-hatch-${safeId(c)})" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>` +
      `<path class="note-highlight-core" d="${d}" stroke="${core}" stroke-width="${Math.max(2.5, sw * 0.42)}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>` +
      statusBadgeSvg(n) +
      `</g>`;
  }
  if (n.type === 'arrow') {
    const p = n.points || [];
    if (p.length < 2) return '';
    const [x1, y1] = p[0];
    const [x2, y2] = p[p.length - 1];
    const d = `M${x1},${y1} L${x2},${y2}`;
    const sw = n.strokeWidth ?? 3;
    return `<g class="note${sel}" data-nid="${n.id}" data-type="arrow">` +
      `<path class="note-hit" d="${d}" stroke="transparent" stroke-width="${sw + 12}" fill="none"/>` +
      `<path class="note-arrow" d="${d}" stroke="${c}" stroke-width="${sw}" marker-end="url(#note-arrowhead-${safeId(c)})" fill="none" stroke-linecap="round"/>` +
      statusBadgeSvg(n) +
      `</g>`;
  }
  if (n.type === 'oval') {
    const p = n.points || [];
    if (p.length < 2) return '';
    const [cx, cy] = p[0];
    const [ex, ey] = p[1];
    const rx = Math.abs(ex - cx), ry = Math.abs(ey - cy);
    if (rx < 3 || ry < 3) return '';
    return `<g class="note${sel}" data-nid="${n.id}" data-type="oval">` +
      `<ellipse class="note-hit" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" stroke="transparent" stroke-width="16" fill="none"/>` +
      `<ellipse class="note-oval" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" stroke="${c}" stroke-width="${n.strokeWidth ?? 2.5}"/>` +
      statusBadgeSvg(n) +
      `</g>`;
  }
  if (n.type === 'sticky') {
    const rot = stableRot(n.id);
    const cx = (n.x ?? 0) + (n.w ?? 160) / 2;
    const cy = (n.y ?? 0) + (n.h ?? 104) / 2;
    return `<g class="note${sel}" data-nid="${n.id}" data-type="sticky" transform="rotate(${rot} ${cx} ${cy})">` +
      `<foreignObject class="note-fo" x="${n.x ?? 0}" y="${n.y ?? 0}" width="${n.w ?? 160}" height="${n.h ?? 104}">` +
      `<div class="note-sticky" style="background:${c};">${esc(n.text ?? '')}</div>` +
      `</foreignObject>${statusBadgeSvg(n)}</g>`;
  }
  // text：深墨文字 + 所选颜色作左侧色条点缀（任意调色板颜色下都保证可读）
  return `<g class="note${sel}" data-nid="${n.id}" data-type="text">` +
    `<foreignObject class="note-fo" x="${n.x ?? 0}" y="${n.y ?? 0}" width="${n.w ?? 160}" height="${n.h ?? 40}">` +
    `<div class="note-text" style="border-left-color:${c};">${esc(n.text ?? '')}</div>` +
    `</foreignObject>${statusBadgeSvg(n)}</g>`;
}

function renderNotes() {
  if (!svg) return;
  svg.innerHTML = markerDefsHtml() + notes.map(noteSvg).join('');
}

/* ---------------- 文本测量（世界 px 下用 14px 字体测） ---------------- */
const measurer = document.createElement('div');
measurer.style.cssText =
  'position:absolute;visibility:hidden;left:-9999px;top:0;' +
  'font:14px/1.45 var(--dslw-font-ui, system-ui);white-space:pre-wrap;word-break:break-word;';
document.body.appendChild(measurer);

function autosizeText(n: AnnotationNote) {
  const padX = 16, padY = 12;
  measurer.style.width = 'max-content';
  measurer.textContent = n.text || '';
  const natural = measurer.scrollWidth + padX * 2;
  n.w = Math.max(48, Math.min(420, Math.round(natural)));
  measurer.style.width = (n.w - padX * 2) + 'px';
  measurer.textContent = n.text || '';
  n.h = Math.max(26, measurer.scrollHeight + padY);
}
function autosizeSticky(n: AnnotationNote) {
  const padX = 20, padY = 16;
  n.w = n.w ?? 160;
  measurer.style.width = (n.w - padX) + 'px';
  measurer.textContent = n.text || '';
  n.h = Math.max(104, measurer.scrollHeight + padY);
}

/* ---------------- 便签/文本编辑（屏幕空间 textarea 覆盖层） ---------------- */
function beginEdit(id: string) {
  const n = notes.find((x) => x.id === id);
  if (!n || (n.type !== 'sticky' && n.type !== 'text')) return;
  closeEditor();
  editingId = id;
  const [sx, sy] = worldToCanvas(n.x ?? 0, n.y ?? 0);
  const z = host.state.zoom;
  const ta = document.createElement('textarea');
  ta.className = 'dslw-note-editor';
  ta.value = n.text ?? '';
  ta.style.left = sx + 'px';
  ta.style.top = sy + 'px';
  ta.style.width = ((n.w ?? 120) * z) + 'px';
  ta.style.height = ((n.h ?? 40) * z) + 'px';
  ta.style.fontSize = Math.max(11, 13 * z) + 'px';
  host.canvas.appendChild(ta);
  editingBox = ta;
  ta.focus();
  ta.select();
  ta.addEventListener('blur', () => commitEdit());
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    } else if (e.key === 'Enter' && n.type === 'text' && !e.shiftKey) {
      e.preventDefault();
      ta.blur();
    }
  });
}
function closeEditor() {
  editingId = null;
  if (editingBox) {
    editingBox.remove();
    editingBox = null;
  }
}
function cancelEdit() {
  const id = editingId;
  closeEditor();
  if (id && notes.find((x) => x.id === id)?.type === 'text') {
    notes = notes.filter((x) => x.id !== id);
    if (selectedId === id) selectedId = null;
    renderNotes();
    scheduleSave();
  }
}
function commitEdit() {
  const id = editingId;
  const ta = editingBox;
  closeEditor();
  if (!id || !ta) return;
  const n = notes.find((x) => x.id === id);
  if (!n) return;
  const val = ta.value.replace(/\s+$/g, '');
  if (n.type === 'text' && !val.trim()) {
    notes = notes.filter((x) => x.id !== id);
    if (selectedId === id) selectedId = null;
  } else {
    n.text = val;
    if (n.type === 'text') autosizeText(n);
    else autosizeSticky(n);
  }
  renderNotes();
  updateCtx();
  scheduleSave();
}

/* ---------------- 工具栏 ---------------- */
function buildToolbar() {
  toolbarEl = document.createElement('div');
  toolbarEl.className = 'dslw-note-toolbar';
  toolbarEl.hidden = true;

  const tools = document.createElement('div');
  tools.className = 'dslw-note-tools';
  const defs: Array<[NoteTool, string, string]> = [
    ['select', 'mouse-pointer-2', '选择'],
    ['hand', 'hand', '抓手（平移）'],
    ['arrow', 'move-up-right', '箭头'],
    ['oval', 'circle', '圈注'],
    ['sticky', 'sticky-note', '便签（单击=纯标签，拖拽=圈选+标签）'],
    ['text', 'type', '文本'],
  ];
  for (const [t, ic, label] of defs) {
    const b = document.createElement('button');
    b.className = 'dslw-note-tool';
    b.dataset.tool = t;
    b.title = label;
    b.innerHTML = `<i data-lucide="${ic}"></i>`;
    b.addEventListener('click', () => setTool(t));
    tools.appendChild(b);
  }
  const exitBtn = document.createElement('button');
  exitBtn.className = 'dslw-note-tool dslw-note-exit';
  exitBtn.title = '退出批注';
  exitBtn.innerHTML = '<i data-lucide="x"></i>';
  exitBtn.addEventListener('click', () => setActive(false));
  tools.appendChild(exitBtn);

  const swatches = document.createElement('div');
  swatches.className = 'dslw-note-swatches';
  PALETTE.forEach((c) => {
    const s = document.createElement('button');
    s.className = 'dslw-note-swatch' + (c === color ? ' active' : '');
    s.style.background = c;
    s.title = c;
    s.addEventListener('click', () => {
      color = c;
      updateSwatches();
    });
    swatches.appendChild(s);
  });

  ctxEl = document.createElement('div');
  ctxEl.className = 'dslw-note-ctx';

  toolbarEl.append(tools, swatches, ctxEl);
  host.canvas.appendChild(toolbarEl);
}

function updateSwatches() {
  toolbarEl.querySelectorAll<HTMLElement>('.dslw-note-swatch').forEach((s) => {
    s.classList.toggle('active', s.style.background === color);
  });
}
function updateCtx() {
  if (!ctxEl) return;
  ctxEl.innerHTML = '';
  if (selectedId) {
    const sel = notes.find((x) => x.id === selectedId);
    if (sel?.anchor) {
      const lbl = host.nodeLabel?.(sel.anchor.nodeId);
      const tag = document.createElement('span');
      tag.className = 'dslw-note-count dslw-note-anchored';
      tag.innerHTML = `<i data-lucide="pin"></i> 已锚定节点${lbl ? `「${esc(lbl)}」` : ''}（随节点移动）`;
      ctxEl.appendChild(tag);
    }
    const del = document.createElement('button');
    del.className = 'dslw-note-ctx-btn';
    const gcnt = selectedGroup ? notes.filter((n) => n.groupId === selectedGroup).length : 1;
    del.innerHTML = `<i data-lucide="trash-2"></i> ${selectedGroup ? `删除整套（${gcnt} 图元）` : '删除所选'}`;
    del.addEventListener('click', () => deleteSelected());
    ctxEl.appendChild(del);
    // 状态：展示当前 + 一键流转 open → done → rejected → open
    const cur = statusOf(sel);
    const next: 'open' | 'done' | 'rejected' = cur === 'open' ? 'done' : cur === 'done' ? 'rejected' : 'open';
    const stBtn = document.createElement('button');
    stBtn.className = 'dslw-note-ctx-btn' + (cur !== 'open' ? ' is-done' : '');
    stBtn.innerHTML = `<i data-lucide="${cur === 'done' ? 'badge-check' : cur === 'rejected' ? 'x-circle' : 'circle'}"></i> ` +
      `状态：${STATUS_META[cur].label} → 标为${STATUS_META[next].label}`;
    stBtn.addEventListener('click', () => markStatusSelected(next));
    ctxEl.appendChild(stBtn);
  }
  const clear = document.createElement('button');
  clear.className = 'dslw-note-ctx-btn';
  clear.innerHTML = '<i data-lucide="eraser"></i> 清空批注';
  clear.addEventListener('click', () => clearAll());
  ctxEl.appendChild(clear);
  const groupIds = new Set(notes.map((n) => n.groupId || n.id));
  const count = document.createElement('span');
  count.className = 'dslw-note-count';
  count.textContent = `${groupIds.size} 套批注 · ${notes.length} 图元`;
  ctxEl.appendChild(count);
  try { createIcons({ icons: lucideIcons }); } catch { /* 图标降级 */ }
}
function updateToolbar() {
  toolbarEl.querySelectorAll<HTMLElement>('.dslw-note-tool').forEach((b) => {
    b.classList.toggle('active', active && b.dataset.tool === tool);
  });
  updateSwatches();
  updateCtx();
}

/* ---------------- 悬停提示（tooltip：类型 + 内容摘要 + 时间） ---------------- */
function ensureTip(): HTMLDivElement {
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.className = 'dslw-note-tip';
    tipEl.hidden = true;
    document.body.appendChild(tipEl);
  }
  return tipEl;
}
function showTip(e: MouseEvent, id: string) {
  const n = notes.find((x) => x.id === id);
  if (!n) return;
  const tip = ensureTip();
  const content = (n.type === 'sticky' || n.type === 'text') && n.text ? n.text.trim() : '';
  const time = n.created
    ? new Date(n.created).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : '';
  const gid = n.groupId ?? null;
  const gcnt = gid ? notes.filter((x) => x.groupId === gid).length : 1;
  const st = STATUS_META[statusOf(n)];
  tip.innerHTML =
    `<div class="dslw-note-tip-main">${TYPE_NAME[n.type]}${gcnt > 1 ? ` <span class="dslw-note-tip-n">· ${gcnt} 图元一套</span>` : ''}` +
    (st.glyph ? ` <span class="dslw-note-tip-st" style="color:${st.color}">${st.glyph} ${st.label}</span>` : '') +
    `</div>` +
    (content ? `<div class="dslw-note-tip-sub">${esc(content)}</div>` : '') +
    (time ? `<div class="dslw-note-tip-time">${time}</div>` : '');
  tip.hidden = false;
  moveTip(e);
}
function moveTip(e: MouseEvent) {
  if (!tipEl || tipEl.hidden) return;
  const pad = 14;
  tipEl.style.left = (e.clientX + pad) + 'px';
  tipEl.style.top = (e.clientY + pad) + 'px';
}
function hideTip() {
  if (tipEl) tipEl.hidden = true;
}

/* ---------------- 模式开关 ---------------- */
export function setActive(on: boolean): void {
  active = on;
  if (on) {
    if (tool === 'off') tool = 'select';
    currentGroupId = uid(); // 开启批注层 = 开始新的一套
  }
  if (!on) {
    tool = 'off';
    currentGroupId = null;  // 退出批注层 = 结束当前套
    closeEditor();
    cancelDrawing();
    selectedId = null;
    selectedGroup = null;
  }
  toolbarEl.hidden = !on;
  svg.classList.toggle('active', on);
  svg.dataset.tool = tool;
  host.canvas.classList.toggle('is-annotating', on);
  const toggle = host.canvas.querySelector<HTMLElement>('#note-toggle');
  toggle?.classList.toggle('is-on', on);
  if (on) toast('批注层已开启：本会话为一套批注，画的都算这一套', 'pen-tool');
  else toast('已退出批注层，当前套完成', 'x');
  updateToolbar();
}
export function setTool(t: NoteTool): void {
  if (!active && t !== 'off') return;
  tool = t;
  hideTip();
  closeEditor();
  cancelDrawing();
  svg.dataset.tool = tool;
  updateToolbar();
}

function cancelDrawing() {
  drawing = null;
  drag = null;
  pan = null;
  stickyGest = null;
  if (draft) {
    draft.remove();
    draft = null;
  }
  host.viewport.classList.remove('is-panning');
}

/* ---------------- 批注增删（按套为单位） ---------------- */
function deleteSelected() {
  if (!selectedId) return;
  if (selectedGroup) notes = notes.filter((n) => n.groupId !== selectedGroup);
  else notes = notes.filter((n) => n.id !== selectedId);
  selectedId = null;
  selectedGroup = null;
  renderNotes();
  updateCtx();
  scheduleSave();
}
/** 标记所选批注（套）的处理状态：一套共享一个状态（所有同套图元同步更新） */
function markStatusSelected(status: 'open' | 'done' | 'rejected') {
  if (!selectedId) return;
  if (selectedGroup) {
    for (const n of notes) if (n.groupId === selectedGroup) n.status = status;
  } else {
    const n = notes.find((x) => x.id === selectedId);
    if (n) n.status = status;
  }
  renderNotes();
  updateCtx();
  scheduleSave();
}
function clearAll() {
  notes = [];
  selectedId = null;
  selectedGroup = null;
  renderNotes();
  updateCtx();
  scheduleSave();
}
function selectNote(id: string) {
  selectedId = id;
  const n = notes.find((x) => x.id === id);
  selectedGroup = n?.groupId ?? null;
  updateCtx();
  renderNotes();
}
function clearSelection() {
  if (selectedId) {
    selectedId = null;
    selectedGroup = null;
    updateCtx();
    renderNotes();
  }
}

/* ---------------- 节点锚定：批注跟随节点（拖动 / 下钻重排） ----------------
   有 anchor 的批注以「节点当前坐标 + 偏移」为准，reflow 时整体平移；
   无 anchor 的历史/空白批注保持绝对坐标，不受影响。 */
function noteBase(n: AnnotationNote): [number, number] {
  if (n.points && n.points.length) return [n.points[0][0], n.points[0][1]];
  return [n.x ?? 0, n.y ?? 0];
}
function translateNote(n: AnnotationNote, dx: number, dy: number) {
  if (n.points) n.points = n.points.map((p) => [Math.round(p[0] + dx), Math.round(p[1] + dy)]);
  if (n.x !== undefined) n.x = Math.round(n.x + dx);
  if (n.y !== undefined) n.y = Math.round(n.y + dy);
}
function applyReflow() {
  let changed = false;
  for (const n of notes) {
    if (!n.anchor || !host.nodePos) continue;
    const p = host.nodePos(n.anchor.nodeId);
    if (!p) continue; // 锚定节点不在当前视图 → 保持原位（合理降级）
    const [bx, by] = noteBase(n);
    const tx = p.x + n.anchor.ox;
    const ty = p.y + n.anchor.oy;
    const dx = tx - bx, dy = ty - by;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    translateNote(n, dx, dy);
    changed = true;
  }
  if (changed) {
    renderNotes();
    updateCtx();
    scheduleSave();
  }
}
let reflowQueued = false;
/** 节点移动/重排后调用：把锚定批注平移到「节点新坐标 + 偏移」（rAF 节流，拖动帧不重渲染风暴） */
export function reflowAnchored(): void {
  if (reflowQueued) return;
  reflowQueued = true;
  requestAnimationFrame(() => {
    reflowQueued = false;
    applyReflow();
  });
}

/* ---------------- 指针交互 ---------------- */
/** 创建批注时锚定检测：起点落在节点上 → 记该节点 + 相对偏移；空白 → 不锚定（绝对坐标） */
function anchorAt(wx: number, wy: number): { nodeId: string; ox: number; oy: number } | undefined {
  return anchorFor([wx, wy], [wx, wy]);
}
/** 锚定：用 hit 点做命中检测（决定锚哪个节点），偏移按 base 点记录（与 reflow 的 noteBase=points[0] 一致） */
function anchorFor(base: [number, number], hit: [number, number]): { nodeId: string; ox: number; oy: number } | undefined {
  if (!host.hitNode || !host.nodePos) return undefined;
  const nodeId = host.hitNode(hit[0], hit[1]);
  if (!nodeId) return undefined;
  const p = host.nodePos(nodeId);
  if (!p) return undefined;
  return { nodeId, ox: Math.round(base[0] - p.x), oy: Math.round(base[1] - p.y) };
}

function onSvgPointerDown(e: PointerEvent) {
  if (!active) return;
  e.stopPropagation(); // 阻断主画布 viewport 的平移/选中，避免两套手势打架
  const wpt = toWorld(e);
  if (tool === 'hand') {
    startPan(e);
    return;
  }
  if (tool === 'select') {
    const el = (e.target as Element).closest?.('.note') as SVGElement | null;
    if (el) {
      const id = el.getAttribute('data-nid')!;
      selectNote(id);
      const n = notes.find((x) => x.id === id)!;
      const ax = n.type === 'oval' ? (n.points?.[0]?.[0] ?? 0) : (n.x ?? 0);
      const ay = n.type === 'oval' ? (n.points?.[0]?.[1] ?? 0) : (n.y ?? 0);
      const gid = n.groupId ?? null;
      const targets = gid ? notes.filter((x) => x.groupId === gid) : [n];
      drag = {
        id, group: gid, offX: wpt[0] - ax, offY: wpt[1] - ay, anchorX: ax, anchorY: ay,
        start: Object.fromEntries(targets.map((t) => [
          t.id, { x: t.x, y: t.y, pts: t.points ? t.points.map((p) => [p[0], p[1]]) : undefined },
        ])),
      };
      e.preventDefault();
      svg.setPointerCapture(e.pointerId);
    } else {
      clearSelection();
      startPan(e);
    }
    return;
  }
  if (tool === 'highlight' || tool === 'arrow' || tool === 'oval') {
    e.preventDefault();
    const id = uid();
    const sw = tool === 'highlight' ? 12 : tool === 'arrow' ? 3 : 2.5;
    notes.push({
      id, type: tool, points: [wpt],
      groupId: currentGroupId ?? undefined,
      anchor: anchorAt(wpt[0], wpt[1]),
      color, strokeWidth: sw,
      created: new Date().toISOString(),
    });
    selectedId = id;
    selectedGroup = currentGroupId;
    drawing = { type: tool, noteId: id, points: [wpt] };
    svg.setPointerCapture(e.pointerId);
    showDraft();
    return;
  }
  if (tool === 'sticky') {
    e.preventDefault();
    // 便签手势：按下记录起点，松开时按「是否拖出圈」区分纯标签 / 圈选+标签
    stickyGest = { start: wpt, pts: [wpt], moved: false };
    svg.setPointerCapture(e.pointerId);
    return;
  }
  if (tool === 'text') {
    e.preventDefault();
    const id = uid();
    notes.push({
      id, type: 'text',
      x: Math.round(wpt[0]), y: Math.round(wpt[1]),
      w: 160, h: 40,
      text: '', groupId: currentGroupId ?? undefined,
      anchor: anchorAt(wpt[0], wpt[1]),
      color, created: new Date().toISOString(),
    });
    selectedId = id;
    selectedGroup = currentGroupId;
    renderNotes();
    beginEdit(id);
  }
}

function onSvgPointerMove(e: PointerEvent) {
  if (!active) return;
  if (pan) {
    hideTip();
    const dx = e.clientX - pan.startX, dy = e.clientY - pan.startY;
    if (!pan.moved && Math.hypot(dx, dy) > 4) pan.moved = true;
    if (!pan.moved) return;
    host.state.panX = pan.startPanX + dx;
    host.state.panY = pan.startPanY + dy;
    host.viewport.classList.add('is-panning');
    host.applyTransform();
    return;
  }
  if (drag) {
    const wpt = toWorld(e);
    const dx = (wpt[0] - drag.offX) - drag.anchorX;
    const dy = (wpt[1] - drag.offY) - drag.anchorY;
    for (const [tid, s] of Object.entries(drag.start)) {
      const t = notes.find((x) => x.id === tid);
      if (!t) continue;
      if (t.type === 'oval' && s.pts && s.pts.length >= 2) {
        t.points = s.pts.map((p) => [p[0] + dx, p[1] + dy]);
      } else if (s.x !== undefined && s.y !== undefined) {
        t.x = Math.round(s.x + dx);
        t.y = Math.round(s.y + dy);
      } else if (s.pts && t.points) {
        t.points = s.pts.map((p) => [p[0] + dx, p[1] + dy]);
      }
    }
    renderNotes();
    return;
  }
  if (stickyGest) {
    const wpt = toWorld(e);
    if (Math.hypot(wpt[0] - stickyGest.start[0], wpt[1] - stickyGest.start[1]) > 6) stickyGest.moved = true;
    if (stickyGest.moved) {
      stickyGest.pts.length = 1;
      stickyGest.pts.push(wpt);
      updateStickyDraft();
    }
    return;
  }
  if (drawing) {
    const wpt = toWorld(e);
    const pts = drawing.points;
    if (drawing.type === 'oval') {
      pts.length = 1;
      pts.push(wpt);
    } else {
      const last = pts[pts.length - 1];
      const minD = drawing.type === 'highlight' ? 1.5 : 2.5;
      if (Math.hypot(wpt[0] - last[0], wpt[1] - last[1]) < minD) return;
      pts.push(wpt);
    }
    updateDraft();
    return;
  }
  moveTip(e);
}

function onSvgPointerUp() {
  if (!active) return;
  if (pan) {
    host.viewport.classList.remove('is-panning');
    pan = null;
    return;
  }
  if (drag) {
    drag = null;
    renderNotes();
    scheduleSave();
    return;
  }
  if (stickyGest) {
    const g = stickyGest;
    stickyGest = null;
    if (draft) {
      draft.remove();
      draft = null;
    }
    const start = g.start;
    if (!g.moved) {
      // 纯标签：单击贴一张便签
      const id = uid();
      notes.push({
        id, type: 'sticky',
        x: Math.round(start[0]), y: Math.round(start[1]),
        w: 160, h: 104, text: '',
        groupId: currentGroupId ?? undefined,
        anchor: anchorAt(start[0], start[1]),
        color, created: new Date().toISOString(),
      });
      selectedId = id;
      selectedGroup = currentGroupId;
      renderNotes();
      beginEdit(id);
    } else {
      const pts = g.pts;
      const [cx, cy] = pts[0];
      const [ex, ey] = pts[pts.length - 1] || pts[0];
      const rx = Math.abs(ex - cx), ry = Math.abs(ey - cy);
      const gid = currentGroupId ?? undefined;
      if (rx < 8 || ry < 8) {
        // 圈太小退化为纯便签
        const id = uid();
        notes.push({
          id, type: 'sticky',
          x: Math.round(start[0]), y: Math.round(start[1]),
          w: 160, h: 104, text: '',
          groupId: gid,
          anchor: anchorAt(start[0], start[1]),
          color, created: new Date().toISOString(),
        });
        selectedId = id;
        selectedGroup = currentGroupId;
        renderNotes();
        beginEdit(id);
        scheduleSave();
        return;
      }
      // 圈选+标签：画一个圈 + 自动在圈下方附带一张便签（同属一套，整体锚定/拖动/删除）
      const ovalId = uid();
      notes.push({
        id: ovalId, type: 'oval',
        points: [[cx, cy], [ex, ey]],
        groupId: gid,
        anchor: anchorFor([cx, cy], [cx, cy]),
        color, strokeWidth: 2.5, created: new Date().toISOString(),
      });
      const stId = uid();
      const sx = Math.round(cx - 80);
      const sy = Math.round(cy + ry + 14);
      notes.push({
        id: stId, type: 'sticky',
        x: sx, y: sy, w: 160, h: 104, text: '',
        groupId: gid,
        anchor: anchorFor([sx, sy], [sx, sy]),
        color, created: new Date().toISOString(),
      });
      selectedId = stId;
      selectedGroup = currentGroupId;
      renderNotes();
      beginEdit(stId);
    }
    scheduleSave();
    return;
  }
  if (drawing) {
    const d = drawing;
    drawing = null;
    if (draft) {
      draft.remove();
      draft = null;
    }
    const n = notes.find((x) => x.id === d.noteId);
    if (n) {
      const pts = d.points;
      const tooShort =
        d.type === 'highlight' ? pts.length < 4
          : d.type === 'oval'
            ? pts.length < 2 || Math.max(Math.abs(pts[1][0] - pts[0][0]), Math.abs(pts[1][1] - pts[0][1])) < 8
            : pts.length < 2 || Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]) < 6;
      if (tooShort) {
        notes = notes.filter((x) => x.id !== n.id);
        if (selectedId === n.id) selectedId = null;
      } else {
        n.points = pts;
        // 区域型笔迹（高亮/圈注）：起点可能在节点外导致未锚定，画完后按包围盒中心做命中检测补锚定，
        // 偏移仍按起点 points[0] 记录，与 reflow 的基准点一致 → 整条笔迹随锚定节点移动/重排
        if ((d.type === 'highlight' || d.type === 'oval') && pts.length >= 2) {
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          for (const [px, py] of pts) {
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
          n.anchor = anchorFor([pts[0][0], pts[0][1]], [(minX + maxX) / 2, (minY + maxY) / 2]);
        }
      }
    }
    renderNotes();
    updateCtx();
    scheduleSave();
  }
}

function startPan(e: PointerEvent) {
  pan = {
    startX: e.clientX, startY: e.clientY,
    startPanX: host.state.panX, startPanY: host.state.panY,
    moved: false,
  };
  svg.setPointerCapture(e.pointerId);
}

function updateStickyDraft() {
  if (!stickyGest) return;
  if (!draft || draft.tagName !== 'ellipse' || draft.id !== 'note-draft') {
    if (draft) draft.remove();
    draft = document.createElementNS('http://www.w3.org/2000/svg', 'ellipse');
    draft.id = 'note-draft';
    draft.style.opacity = '0.65';
    draft.setAttribute('stroke', color);
    draft.setAttribute('stroke-width', '2.5');
    draft.setAttribute('stroke-dasharray', '7 5');
    draft.setAttribute('fill', 'none');
    svg.appendChild(draft);
  }
  const [cx, cy] = stickyGest.pts[0];
  const [ex, ey] = stickyGest.pts[stickyGest.pts.length - 1] || stickyGest.pts[0];
  draft.setAttribute('cx', String(cx));
  draft.setAttribute('cy', String(cy));
  draft.setAttribute('rx', String(Math.abs(ex - cx)));
  draft.setAttribute('ry', String(Math.abs(ey - cy)));
}

function showDraft() {
  const isOval = drawing?.type === 'oval';
  const want = isOval ? 'ellipse' : 'path';
  if (!draft || draft.tagName !== want) {
    if (draft) draft.remove();
    draft = document.createElementNS('http://www.w3.org/2000/svg', want);
    draft.id = 'note-draft';
    if (!isOval) draft.setAttribute('fill', 'none');
    svg.appendChild(draft);
  }
  updateDraft();
}
function updateDraft() {
  if (!draft || !drawing) return;
  const pts = drawing.points;
  if (drawing.type === 'oval') {
    const [cx, cy] = pts[0];
    const [ex, ey] = pts[1] || pts[0];
    draft.style.opacity = '0.65';
    draft.setAttribute('cx', String(cx));
    draft.setAttribute('cy', String(cy));
    draft.setAttribute('rx', String(Math.abs(ex - cx)));
    draft.setAttribute('ry', String(Math.abs(ey - cy)));
    draft.setAttribute('stroke', color);
    draft.setAttribute('stroke-width', '2.5');
    draft.setAttribute('stroke-dasharray', '7 5');
    return;
  }
  draft.style.opacity = drawing.type === 'highlight' ? '0.55' : '0.8';
  if (drawing.type === 'highlight') {
    draft.setAttribute('d', polylineD(pts));
    draft.setAttribute('stroke', color);
    draft.setAttribute('stroke-width', '12');
    draft.setAttribute('stroke-linecap', 'round');
    draft.setAttribute('stroke-linejoin', 'round');
  } else {
    const [x1, y1] = pts[0];
    const [x2, y2] = pts[pts.length - 1];
    draft.setAttribute('d', `M${x1},${y1} L${x2},${y2}`);
    draft.setAttribute('stroke', color);
    draft.setAttribute('stroke-width', '3');
    draft.setAttribute('stroke-linecap', 'round');
    draft.setAttribute('marker-end', `url(#note-arrowhead-${safeId(color)})`);
  }
}

/* ---------------- 持久化（防抖写后端 + 加载恢复） ---------------- */
function scheduleSave() {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    void saveNotes();
  }, 800);
}
async function saveNotes(): Promise<void> {
  const f = host.feature();
  if (!f) return; // 离线：仅内存
  try {
    await fetch(API_BASE + '/api/canvas-notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ feature: f, canvas_notes: notes }),
    });
  } catch {
    /* 网络抖动不打断批注，下次变更再试 */
  }
}
export async function loadNotes(feature: string | null): Promise<void> {
  notes = [];
  selectedId = null;
  selectedGroup = null;
  closeEditor();
  if (feature) {
    try {
      const res = await fetch(API_BASE + '/api/canvas-notes?feature=' + encodeURIComponent(feature));
      if (res.ok) {
        const d = await res.json() as { canvas_notes?: AnnotationNote[] };
        notes = Array.isArray(d.canvas_notes) ? d.canvas_notes : [];
      }
    } catch {
      /* 离线 */
    }
  }
  renderNotes();
  updateCtx();
}
export function getNotes(): AnnotationNote[] {
  return notes;
}

function toast(msg: string, icon?: string) {
  if (host.toast) host.toast(msg, icon);
}

/* ---------------- 初始化 ---------------- */
export function initAnnotations(h: AnnoHost): void {
  host = h;
  const NS = 'http://www.w3.org/2000/svg';
  svg = document.createElementNS(NS, 'svg');
  svg.id = 'annotations';
  svg.classList.add('dslw-annotations');
  svg.setAttribute('aria-hidden', 'true');
  // 挂在 world 内、nodes-layer 之前（DOM 顺序：connections → probe-fx → annotations → nodes-layer）
  host.world.insertBefore(svg, host.nodesLayer);

  svg.addEventListener('pointerdown', onSvgPointerDown);
  svg.addEventListener('pointermove', onSvgPointerMove);
  svg.addEventListener('pointerup', onSvgPointerUp);
  svg.addEventListener('pointercancel', () => cancelDrawing());
  // 悬停提示：进入 .note 显示（类型+内容+时间），离开 .note 隐藏
  svg.addEventListener('mouseover', (e) => {
    if (!active) return;
    const el = (e.target as Element).closest?.('.note') as SVGElement | null;
    if (el) showTip(e, el.getAttribute('data-nid')!);
  });
  svg.addEventListener('mouseout', (e) => {
    const from = (e.target as Element).closest?.('.note');
    const to = (e.relatedTarget as Element | null)?.closest?.('.note');
    if (from && from !== to) hideTip();
  });
  svg.addEventListener('dblclick', (e) => {
    if (!active || tool !== 'select') return;
    const el = (e.target as Element).closest?.('.note') as SVGElement | null;
    if (!el) return;
    const t = el.getAttribute('data-type');
    if (t === 'sticky' || t === 'text') {
      beginEdit(el.getAttribute('data-nid')!);
      e.stopPropagation();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!active) return;
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedId) {
        e.preventDefault();
        deleteSelected();
      }
    } else if (e.key === 'Escape') {
      if (editingId) cancelEdit();
      else if (selectedId) clearSelection();
      else setActive(false);
    }
  });

  const toggle = host.canvas.querySelector<HTMLElement>('#note-toggle');
  toggle?.addEventListener('click', () => setActive(!active));

  buildToolbar();
  renderNotes();
  updateToolbar();

  // 验收/自测钩子（verify_c.py 驱动，不参与业务路径）
  (window as any).__dslwNotes = {
    setActive,
    setTool,
    getNotes,
    loadNotes,
    clearAll,
    selectedId: () => selectedId,
    isActive: () => active,
    currentTool: () => tool,
    groupCount: () => new Set(notes.map((n) => n.groupId || n.id)).size,
    setColor: (c: string) => { color = c; updateSwatches(); },
    reflowAnchored,
    markStatus: (id: string, status: 'open' | 'done' | 'rejected') => {
      selectedId = id;
      const n = notes.find((x) => x.id === id);
      selectedGroup = n?.groupId ?? null;
      markStatusSelected(status);
    },
  };
}
