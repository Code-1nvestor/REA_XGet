import struct, sys
QM_MAGIC = bytes([0x3c, 0xb8, 0x64, 0x18, 0xca, 0xef, 0x9c, 0x95, 0xcd, 0x21, 0x1c, 0xbf, 0x60, 0xa1, 0xbd, 0xdd])
NAMES = {0x2f: 'Contexts', 0x42: 'Hashes', 0x69: 'Messages', 0x88: 'NumerusRules', 0x96: 'Dependencies'}
data = open(sys.argv[1], 'rb').read()
print('filesize', len(data))
pos = 16
while pos + 5 <= len(data):
    tag = data[pos]
    (blen,) = struct.unpack('>I', data[pos+1:pos+5])
    name = NAMES.get(tag, 'UNKNOWN(0x%02x)' % tag)
    print(f'pos={pos:6d} tag={name:14s} len={blen:6d} end={pos+5+blen}')
    if tag not in NAMES or blen > len(data):
        print('  !! invalid, hexdump around:', data[pos:pos+16].hex(' '))
        break
    pos += 5 + blen
print('final pos', pos)
