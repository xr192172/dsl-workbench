# -*- coding: utf-8 -*-
"""阶段C·批注状态端到端UI验收（前端 5173 vite + 后端 3100）
闭环：API 预置批注 → 前端加载渲染徽标 → __dslwNotes.markStatus 标 done →
       验证后端持久化 + digest 归组 + 画布徽标 → 清理还原
"""
import json
import time
import urllib.request

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:3100"
FEATURE = "design-canvas"
API = BASE + "/api"


def api_post(path, payload):
    req = urllib.request.Request(
        API + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def api_get(path):
    with urllib.request.urlopen(API + path, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(f"  {'✅' if ok else '❌'} {name}" + (f"  {detail}" if detail else ""))


# ---- 0. 预置：清空 + 写两条批注（open 高亮锚定文件 / done 便签）----
api_post("/canvas-notes", {"feature": FEATURE, "canvas_notes": []})
notes = [
    {"id": "e2e-1", "groupId": "e2e-g1", "type": "highlight",
     "anchor": {"nodeId": "file_camera_chain_ts"}, "points": [[100, 100], [150, 120], [200, 100]],
     "text": "E2E 验收：rebuildChains 匹配阈值待评估", "color": "#fbbf24", "status": "open"},
    {"id": "e2e-2", "groupId": "e2e-g2", "type": "sticky",
     "x": 320, "y": 220, "w": 160, "h": 104,
     "text": "E2E 验收：这条已处理", "color": "#fde68a", "status": "done"},
]
api_post("/canvas-notes", {"feature": FEATURE, "canvas_notes": notes})
print("[0] 已预置 open×1 + done×1 批注")

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    # 关键：把前端 API_BASE 指向新后端 3100（默认 8123 是旧后端）
    page.add_init_script("window.__DSLWB_API_BASE = 'http://127.0.0.1:3100';")
    page.goto("http://localhost:5173")
    page.wait_for_load_state("networkidle")
    page.wait_for_selector("#annotations", timeout=15000)
    page.wait_for_function("() => window.__dslwNotes && window.__dslwNotes.getNotes().length === 2", timeout=15000)

    # ---- 1. 加载验证：批注层存在 + 状态回读 + 徽标渲染 ----
    print("\n[1] 加载验证（open×1 + done×1）")
    st = page.evaluate("""() => {
      const ns = window.__dslwNotes.getNotes();
      const badges = [...document.querySelectorAll('#annotations .note-status')]
        .map(b => ({ status: b.getAttribute('data-status'), n: b.closest('g') ? 1 : 1 }));
      return {
        n: ns.length,
        s1: ns.find(x => x.id === 'e2e-1')?.status,
        s2: ns.find(x => x.id === 'e2e-2')?.status,
        badgeCount: document.querySelectorAll('#annotations .note-status').length,
        doneBadges: document.querySelectorAll('#annotations .note-status[data-status="done"]').length,
        hasToggle: !!document.querySelector('#note-toggle'),
      };
    }""")
    check("批注层 #annotations 存在", True)
    check("前端读回 2 条批注", st["n"] == 2, f"n={st['n']}")
    check("e2e-1=open / e2e-2=done 状态回读", st["s1"] == "open" and st["s2"] == "done", f"{st['s1']}/{st['s2']}")
    check("画布渲染 done 徽标(✓)", st["doneBadges"] == 1, f"doneBadges={st['doneBadges']}")
    check("批注开关 #note-toggle 存在", st["hasToggle"])

    # ---- 2. 读语义文档（digest）：done 应归入「已处理」----
    print("\n[2] 读语义文档 digest")
    d = api_get("/canvas-notes/digest?feature=" + FEATURE)
    check("digest 总数=2 open=1 done=1", d.get("total") == 2 and d.get("open") == 1 and d.get("done") == 1,
          f"total={d.get('total')} open={d.get('open')} done={d.get('done')}")
    check("digest 已处理段含 done 批注文字", "E2E 验收：这条已处理" in d.get("markdown", "") and "已处理" in d.get("markdown", ""))
    check("digest 待处理段含 open 批注文字", "E2E 验收：rebuildChains 匹配阈值待评估" in d.get("markdown", "") and "待处理" in d.get("markdown", ""))

    # ---- 3. UI 钩子标 done：把 e2e-g1（open）标 done → 画布徽标出现 ----
    print("\n[3] UI 钩子 markStatus 标 done")
    page.evaluate("() => window.__dslwNotes.markStatus('e2e-1', 'done')")
    page.wait_for_timeout(1500)  # 等防抖 800ms 写后端
    st3 = page.evaluate("""() => ({
      s1: window.__dslwNotes.getNotes().find(x => x.id === 'e2e-1')?.status,
      doneBadges: document.querySelectorAll('#annotations .note-status[data-status="done"]').length,
    })""")
    check("e2e-1 前端状态已变 done", st3["s1"] == "done", f"s1={st3['s1']}")
    check("画布 done 徽标 = 2", st3["doneBadges"] == 2, f"doneBadges={st3['doneBadges']}")

    # 后端持久化验证（读回 status）
    back = api_get("/canvas-notes?feature=" + FEATURE)
    done_ids = sorted(n["id"] for n in back["canvas_notes"] if n.get("status") == "done")
    check("后端持久化 done=[e2e-1,e2e-2]", done_ids == ["e2e-1", "e2e-2"], f"done={done_ids}")
    d2 = api_get("/canvas-notes/digest?feature=" + FEATURE)
    check("digest 更新 open=0 done=2", d2.get("open") == 0 and d2.get("done") == 2,
          f"open={d2.get('open')} done={d2.get('done')}")

    page.screenshot(path="_c_e2e_notes.png", full_page=False)
    print("\n[截图] _c_e2e_notes.png")

    browser.close()

# ---- 4. 清理还原 ----
api_post("/canvas-notes", {"feature": FEATURE, "canvas_notes": []})
print("\n[4] 已清理还原 canvas_notes")

fails = [r for r in results if not r[1]]
print(f"\n==== 验收 {'通过 ✅' if not fails else '失败 ❌'}：{len(results) - len(fails)}/{len(results)} 通过 ====")
if fails:
    for name, _, detail in fails:
        print(f"  ❌ {name}  {detail}")
    raise SystemExit(1)
