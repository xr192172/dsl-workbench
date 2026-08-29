import urllib.request, json

raw = json.load(urllib.request.urlopen('http://127.0.0.1:8123/api/mind-map-teach?feature=design-canvas'))
d = raw['mind_map']
root = d['root']
print("root keys:", list(root.keys()))
print("root.meta keys:", list(root.get('meta', {}).keys()))
print("root.children count:", len(root.get('children', [])))
print("crossEdges count:", len(root.get('meta', {}).get('crossEdges', [])))

f3 = root['children'][0]
print("\n--- first feature:", f3.get('id'), f3.get('label'))
print("children kinds:", [c.get('kind') for c in f3.get('children', [])])
sg = [c for c in f3.get('children', []) if c.get('kind') == 'stepgroup']
if sg:
    print("stepgroup meta keys:", list(sg[0].get('meta', {}).keys()))
    print("stepgroup children kinds:", [c.get('kind') for c in sg[0].get('children', [])])
    print("flowEdges:", json.dumps(sg[0].get('meta', {}).get('flowEdges', []), ensure_ascii=False))
    print("gaps:", len(sg[0].get('meta', {}).get('gaps', [])))
    steps = [c for c in sg[0].get('children', []) if c.get('kind') == 'step']
    print("steps:", len(steps), "ids:", [s.get('id') for s in steps[:10]])
else:
    print("NO stepgroup under feature")
    print("f3.children first node:", json.dumps(f3.get('children', [])[0], ensure_ascii=False)[:500])
