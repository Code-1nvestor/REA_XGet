#!/usr/bin/env python3
"""Read-only strings extractor for reverse analysis.
Extracts ASCII and UTF-16LE readable strings from binary files."""
import re
import sys
import json

MIN_LEN = 5

def extract_ascii(data: bytes, min_len=MIN_LEN):
    pat = re.compile(rb'[\x20-\x7e]{%d,}' % min_len)
    return [m.group().decode('ascii', 'replace') for m in pat.finditer(data)]

def extract_utf16le(data: bytes, min_len=MIN_LEN):
    # UTF-16LE: printable ascii char + null byte sequences
    pat = re.compile((rb'(?:[\x20-\x7e]\x00){%d,}' % min_len))
    out = []
    for m in pat.finditer(data):
        try:
            out.append(m.group().decode('utf-16-le'))
        except Exception:
            pass
    return out

def extract_cjk(data: bytes):
    """Extract UTF-16LE strings containing CJK chars (for .qm files with Chinese)."""
    # CJK Unified Ideographs U+4E00-U+9FFF in UTF-16LE: bytes 00-FF in range
    # Match sequences of (bmp char)\x00 where char is printable or CJK
    pat = re.compile(rb'(?:[\x00-\xff][\x4e-\x9f]){2,}')
    out = []
    for m in pat.finditer(data):
        try:
            s = m.group().decode('utf-16-le')
            if len(s) >= 2:
                out.append(s)
        except Exception:
            pass
    return out

def extract_utf8_cjk(data: bytes):
    """Extract UTF-8 encoded CJK text (common in Qt5 .qm files)."""
    # CJK in UTF-8: 0xE4-0xE9 followed by two continuation bytes
    pat = re.compile(rb'(?:[\xe4-\xe9][\x80-\xbf][\x80-\xbf][\x20-\x7e]*){2,}')
    out = []
    for m in pat.finditer(data):
        try:
            out.append(m.group().decode('utf-8'))
        except Exception:
            pass
    return out

def main():
    path = sys.argv[1]
    mode = sys.argv[2] if len(sys.argv) > 2 else 'all'
    with open(path, 'rb') as f:
        data = f.read()
    result = {}
    if mode in ('all', 'ascii'):
        result['ascii'] = extract_ascii(data)
    if mode in ('all', 'utf16'):
        result['utf16le'] = extract_utf16le(data)
    if mode in ('all', 'cjk'):
        result['utf8_cjk'] = extract_utf8_cjk(data)
    print(json.dumps({k: v for k, v in result.items()}, ensure_ascii=False, indent=1))

if __name__ == '__main__':
    main()
