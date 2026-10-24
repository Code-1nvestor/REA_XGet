#!/usr/bin/env python3
"""Qt .qm translation file string extractor (handles zlib-compressed messages).
Read-only analysis tool."""
import re
import sys
import zlib
import json

def try_inflate_all(data: bytes):
    """Find and decompress every zlib stream in the file."""
    blobs = []
    i = 0
    n = len(data)
    while i < n - 2:
        if data[i] == 0x78:
            try:
                d = zlib.decompressobj()
                out = d.decompress(data[i:])
                if out and len(out) > 4:
                    blobs.append((i, out))
                    # skip consumed
                    consumed = n - i - len(d.unused_data)
                    i += max(consumed, 1)
                    continue
            except Exception:
                pass
        i += 1
    return blobs

def extract_strings(blob: bytes):
    """Extract UTF-16LE strings (Qt qm internal) and UTF-8 strings."""
    out = []
    # UTF-16LE sequences (printable + CJK)
    for m in re.finditer(rb'(?:[\x20-\x7e\x00-\xff][\x00-\x40\x4e-\x9f\xa1-\xff]){3,}', blob):
        # validate round-trip
        raw = m.group()
        if len(raw) % 2:
            raw = raw[:-1]
        try:
            s = raw.decode('utf-16-le')
            # keep only strings with at least 2 printable/CJK chars
            printable = sum(1 for c in s if c.isprintable() or c in '\n\t')
            if printable >= len(s) * 0.7 and len(s) >= 3:
                out.append(('utf16', s))
        except Exception:
            pass
    # UTF-8 sequences with CJK or long ASCII
    for m in re.finditer(rb'(?:[\xe4-\xe9][\x80-\xbf][\x80-\xbf]|[\x20-\x7e]){4,}', blob):
        try:
            s = m.group().decode('utf-8')
            if len(s) >= 4:
                out.append(('utf8', s))
        except Exception:
            pass
    return out

def main():
    path = sys.argv[1]
    with open(path, 'rb') as f:
        data = f.read()
    results = []
    # raw section strings
    for enc, s in extract_strings(data):
        results.append({'origin': 'raw', 'enc': enc, 'text': s})
    # inflated sections
    for off, blob in try_inflate_all(data):
        for enc, s in extract_strings(blob):
            results.append({'origin': f'zlib@{off}', 'enc': enc, 'text': s})
    # dedupe preserve order
    seen = set()
    uniq = []
    for r in results:
        key = r['text']
        if key not in seen:
            seen.add(key)
            uniq.append(r)
    print(json.dumps(uniq, ensure_ascii=False, indent=1))

if __name__ == '__main__':
    main()
