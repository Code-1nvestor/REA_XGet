import json
data = json.load(open('E:/WorkBuddy_workspace/REA_XGet/analysis/xget_exe_strings.json', encoding='utf-8'))
for k, v in data.items():
    print(f'===== {k} ({len(v)}) =====')
    for s in v:
        print(' ', repr(s))
