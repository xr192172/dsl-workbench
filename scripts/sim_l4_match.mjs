// 模拟：L4 单步文件视图加入「步内类型匹配边」后能覆盖多少孤立
import { readFileSync } from 'node:fs';
const mm = JSON.parse(readFileSync('C:/Users/Admin/Downloads/Browsers/Microsoft Edge/design-canvas-main/design-canvas/.design-canvas/mindmap/design-canvas.teach.json', 'utf8'));
const fs = (mm.root.children || []).filter((c) => c.kind === 'feature');
let steps = 0, totalFiles = 0, isoBefore = 0, addedByMatch = 0, viewsFixed = 0;
const clean = (t) => {
  if (!t) return null;
  const m = String(t).match(/^[A-Za-z_$][\w$]*\(\s*([^)]*?)\s*\)$/);
  return m ? m[1] : String(t);
};
for (const f of fs) {
  const sg = (f.children || []).find((c) => c.kind === 'stepgroup');
  const sts = (sg?.children || []).filter((c) => c.kind === 'step');
  for (const s of sts) {
    steps++;
    const fp = s.meta?.filePins || [];
    totalFiles += fp.length;
    const outById = {};
    for (const p of fp) for (const o of (p.outputs || [])) {
      const t = clean(o.t); if (!t) continue;
      (outById[t] = outById[t] || []).push(p.path);
    }
    const inById = {};
    for (const p of fp) for (const i of (p.inputs || [])) {
      const t = clean(i.t); if (!t) continue;
      (inById[t] = inById[t] || []).push(p.path);
    }
    const matched = new Set();
    for (const k of Object.keys(outById)) {
      if (!inById[k]) continue;
      for (const a of outById[k]) for (const b of inById[k]) if (a !== b) matched.add(`${a}|${b}`);
    }
    if (fp.length > 1 && matched.size === 0) isoBefore++;
    if (matched.size > 0) viewsFixed++;
    addedByMatch += matched.size;
  }
}
console.log('steps:', steps, 'totalFiles:', totalFiles);
console.log('views with >=2 files but 0 intra-step type edges:', isoBefore);
console.log('intra-step type-matched edges added:', addedByMatch);
console.log('views fixed by type-match:', viewsFixed);
