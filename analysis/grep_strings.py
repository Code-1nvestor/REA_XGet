import json, re, sys

path = sys.argv[1]
data = json.load(open(path, encoding='utf-8'))
strings = []
for k, v in data.items():
    strings.extend(v)

pats = {
    'urls': re.compile(r'https?://[^\s"\'<>]{4,}'),
    'exe_proc': re.compile(r'\b[\w\-\.]+\.exe\b', re.I),
    'config_files': re.compile(r'\b[\w\-]+\.(ini|json|cfg|conf|xml|db|sqlite|qm|pak)\b', re.I),
    'registry': re.compile(r'(HKEY_|Software\\\\|Registry)', re.I),
    'api_paths': re.compile(r'(/api/|/v[0-9]/|aigosoft|xget)', re.I),
    'qt_classes': re.compile(r'\bQ(Abstract|Cef|Network|Web|Download|DL)\w+'),
    'cmdline': re.compile(r'(--\w[\w\-]+)'),
}
out = {}
for name, pat in pats.items():
    hits = []
    seen = set()
    for s in strings:
        for m in pat.finditer(s):
            v = m.group(0)
            if v not in seen:
                seen.add(v)
                hits.append(v)
    out[name] = hits

for k, v in out.items():
    print(f'===== {k} ({len(v)}) =====')
    for h in v[:120]:
        print(' ', h)
