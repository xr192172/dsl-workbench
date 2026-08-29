"""抓取侧栏问题清单：定位当前视图 + 逐视图孤立节点来源"""
from playwright.sync_api import sync_playwright
import json

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1600, "height": 1000})
    page.goto("http://localhost:5173", wait_until="networkidle", timeout=40000)
    page.wait_for_timeout(2500)
    page.wait_for_selector(".dslw-node", timeout=10000)
    # 当前视图与项目结构
    info = page.evaluate("""() => {
      const s = window.__dslwContract?.state;
      if (!s) return {err:'no'};
      const v = s.stack?.[s.stack.length-1];
      return { viewId: v?.id, projectId: s.project?.id, projectTitle: s.project?.title,
               sources: (window.__dslwSources||[]).map(x=>x.id) };
    }""")
    print("INFO:", json.dumps(info, ensure_ascii=False))
    page.evaluate("""() => { document.querySelector('.dslw-nav-item[data-nav="issues"]')?.click(); }""")
    page.wait_for_timeout(800)
    out = page.evaluate("""() => {
      const count = document.querySelector('.dslw-sv-count')?.textContent?.trim() || 'N/A';
      const items = [...document.querySelectorAll('.dslw-sv-issue')].map(e => {
        const tag = e.querySelector('.dslw-badge')?.textContent?.trim() || '?';
        const title = e.querySelector('.dslw-sv-ititle')?.textContent?.trim() || '';
        const node = e.querySelector('.dslw-sv-inode')?.textContent?.trim() || '';
        return { tag, title, node };
      });
      return { count, n: items.length, items };
    }""")
    b.close()
    print(json.dumps(out, ensure_ascii=False, indent=2))
