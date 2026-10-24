# debug: how far does subitem parsing get inside the Messages block?
import struct, sys, zlib
import importlib.util
spec = importlib.util.spec_from_file_location('qp', 'E:/WorkBuddy_workspace/REA_XGet/analysis/qm_parse.py')
qp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qp)

data = open(sys.argv[1], 'rb').read()
pos = 16
while pos + 5 <= len(data):
    tag = data[pos]
    (blen,) = struct.unpack('>I', data[pos+1:pos+5])
    block = data[pos+5:pos+5+blen]
    if tag == 0x69:
        # walk subitems manually
        p = 0
        count = 0
        while p + 5 <= len(block):
            stag = block[p]
            if stag == 1:
                p += 1
                count += 1
                continue
            (slen,) = struct.unpack('>I', block[p+1:p+5])
            if stag not in (2,3,4,5,6,7,8) or p+5+slen > len(block):
                print(f'!! desync at sub-offset {p}: stag=0x{stag:02x} slen={slen} (block len {len(block)})')
                print('   hex:', block[p:p+24].hex(' '))
                break
            p += 5 + slen
        print(f'messages flushed: {count}, consumed {p}/{len(block)}')
    pos += 5 + blen
