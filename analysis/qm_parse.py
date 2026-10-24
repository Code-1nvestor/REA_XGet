#!/usr/bin/env python3
"""Proper Qt .qm file parser - extracts context/sourceText/translation triples.
Format reference: Qt qtranslator.cpp - blocks of (tag:u8, len:u32BE, data);
message subitems: Tag_End=1, Tag_SourceText16=2(UTF-16BE), Tag_Translation=3(maybe zlib),
Tag_Context16=4(UTF-16BE), Tag_SourceText=6(UTF-8), Tag_Context=7(UTF-8), Tag_Comment=8."""
import sys
import json
import zlib
import struct

QM_MAGIC = bytes([0x3c, 0xb8, 0x64, 0x18, 0xca, 0xef, 0x9c, 0x95,
                  0xcd, 0x21, 0x1c, 0xbf, 0x60, 0xa1, 0xbd, 0xdd])

BLOCK_MESSAGES = 0x69  # Qt: Contexts=0x2f, Hashes=0x42, Messages=0x69, NumerusRules=0x88, Dependencies=0x96

def parse(path):
    with open(path, 'rb') as f:
        data = f.read()
    if not data.startswith(QM_MAGIC):
        raise SystemExit('not a qm file')
    pos = 16
    translations = []
    contexts = {}
    while pos < len(data):
        if pos + 5 > len(data):
            break
        tag = data[pos]
        (blen,) = struct.unpack('>I', data[pos+1:pos+5])
        block = data[pos+5:pos+5+blen]
        if tag == BLOCK_MESSAGES:  # Messages
            translations.extend(parse_messages(block))
        pos += 5 + blen
    return translations

def parse_messages(block):
    out = []
    pos = 0
    while pos < len(block):
        if pos + 5 > len(block):
            break
        stag = block[pos]
        (slen,) = struct.unpack('>I', block[pos+1:pos+5])
        if slen == 0xFFFFFFFF:  # special: empty payload (e.g. untranslated)
            if out and out[-1].get('_open'):
                rec = out[-1]
            else:
                rec = {'_open': True}
                out.append(rec)
            if stag == 3:
                rec['translation'] = ''
            pos += 5
            continue
        payload = block[pos+5:pos+5+slen]
        if stag == 1:  # Tag_End (single byte, no length field) - flush current message
            if out and out[-1].get('_open'):
                del out[-1]['_open']
            pos += 1
            continue
        rec = None
        if out and out[-1].get('_open'):
            rec = out[-1]
        else:
            rec = {'_open': True}
            out.append(rec)
        if stag == 2:  # SourceText16 UTF-16BE
            rec['source'] = payload.decode('utf-16-be', 'replace')
        elif stag == 3:  # Translation (maybe zlib; UTF-16BE per QM spec)
            try:
                if payload[:1] == b'\x78' and len(payload) > 2:
                    payload = zlib.decompress(payload)
                if len(payload) >= 2:
                    rec['translation'] = payload.decode('utf-16-be', 'replace')
                else:
                    rec['translation'] = payload.decode('latin1', 'replace')
            except Exception:
                rec['translation'] = payload.decode('latin1', 'replace')
        elif stag == 4:  # Context16 UTF-16BE
            rec['context'] = payload.decode('utf-16-be', 'replace')
        elif stag == 6:  # SourceText UTF-8
            rec['source'] = payload.decode('utf-8', 'replace')
        elif stag == 7:  # Context UTF-8
            rec['context'] = payload.decode('utf-8', 'replace')
        elif stag == 8:  # Comment
            rec['comment'] = payload.decode('utf-8', 'replace')
        pos += 5 + slen
    return [r for r in out if not r.get('_open')]

if __name__ == '__main__':
    res = parse(sys.argv[1])
    print(json.dumps(res, ensure_ascii=False, indent=1))
