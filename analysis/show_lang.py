import json, sys
data = json.load(open('E:/WorkBuddy_workspace/REA_XGet/analysis/lang_zh_parsed.json', encoding='utf-8'))
for r in data:
    src = r.get('source', '')
    tr = r.get('translation', '')
    if len(src) > 70:
        src = src[:70] + '...'
    if len(tr) > 70:
        tr = tr[:70] + '...'
    ctx = r.get('context', '')
    print(f'[{ctx}] {src!r} => {tr!r}')
