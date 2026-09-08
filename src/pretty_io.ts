/**
 * pretty_io —— 把入参/出参（任意 JSON 值）渲染成"人类可读款式"的阅读器。
 *
 * 不做死板 JSON 文本灌眼，而是：
 *   - 键名 humanize：order_id → "Order ID"、myField → "My Field"（标签化）
 *   - 值按类型区分款式：字符串带引号可截断、数字/布尔独立、null 弱化
 *   - 嵌套对象 → 折叠卡片（<details>，显示"N 字段"），数组 → 折叠列表（"N 项"）
 *   - 均 HTML 转义，安全 innerHTML
 *
 * 返回 HTML 片段（可直接赋给 .innerHTML）；样式见 app.css 的 .pio-*。
 */

const esc = (v: unknown): string => String(v === undefined || v === null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 字段名 → 可读标签：snake_case / camelCase → 空格分隔的标题式词组 */
export function humanizeKey(k: string): string {
  const s = String(k)
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return (s[0] ? s[0].toUpperCase() + s.slice(1) : k);
}

/** humanize 后太长就截断成标题用短标签（避免字段名撑破布局） */
function shortLabel(k: string): string {
  const h = humanizeKey(k);
  return h.length > 24 ? h.slice(0, 23) + '…' : h;
}

/** 单值渲染；isField=true 时用于 key:value 对的值（对象/数组也要能折） */
function value(v: unknown): string {
  if (v === null || v === undefined) return '<span class="pio-null">null</span>';
  switch (typeof v) {
    case 'string':
      if (v.length === 0) return '<span class="pio-str">“”</span>';
      return `<span class="pio-str" title="${esc(v)}">“${esc(v.length > 60 ? v.slice(0, 60) + '…' : v)}”</span>`;
    case 'number':
      return `<span class="pio-num">${esc(v)}</span>`;
    case 'boolean':
      return `<span class="pio-bool">${v ? 'true' : 'false'}</span>`;
    case 'object':
      if (Array.isArray(v)) return foldable(v, '项', (v as unknown[]).map((it) => `<div class="pio-item">${value(it)}</div>`).join(''));
      const keys = Object.keys(v as Record<string, unknown>);
      if (keys.length === 0) return '<span class="pio-null">{ }</span>';
      return foldable(v, '字段', keys.map((k) =>
        `<div class="pio-row"><span class="pio-key">${esc(shortLabel(k))}</span><div class="pio-val">${value((v as Record<string, unknown>)[k])}</div></div>`,
      ).join(''));
    default:
      return esc(v);
  }
}

/** 折叠容器：summary 显示类型统计，折叠体内含列表 */
function foldable(v: unknown, unit: string, body: string): string {
  const n = Array.isArray(v) ? (v as unknown[]).length : Object.keys(v as Record<string, unknown>).length;
  return `<details class="pio-fold"><summary>${unit} · ${n}</summary><div class="pio-fold-body">${body}</div></details>`;
}

/** 顶层：把整个入参对象渲染成字段行（不包一层"对象·N字段"折叠，直接平铺见底） */
export function prettyIO(value_: unknown): string {
  if (value_ === undefined || value_ === null) return '<span class="pio-null">（无）</span>';
  if (typeof value_ !== 'object' || Array.isArray(value_)) return value(value_);
  const obj = value_ as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return '<span class="pio-null">（空）</span>';
  return keys.map((k) =>
    `<div class="pio-row"><span class="pio-key">${esc(shortLabel(k))}</span><div class="pio-val">${value(obj[k])}</div></div>`,
  ).join('');
}