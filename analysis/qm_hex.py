import struct, sys
data = open(sys.argv[1], 'rb').read()
pos = 16
while pos + 5 <= len(data):
    tag = data[pos]
    (blen,) = struct.unpack('>I', data[pos+1:pos+5])
    if tag == 0x69:
        block = data[pos+5:pos+5+blen]
        start = int(sys.argv[2], 0)
        n = int(sys.argv[3], 0) if len(sys.argv) > 3 else 256
        chunk = block[start:start+n]
        # hexdump
        for i in range(0, len(chunk), 16):
            row = chunk[i:i+16]
            hexs = ' '.join(f'{b:02x}' for b in row)
            asc = ''.join(chr(b) if 32 <= b < 127 else '.' for b in row)
            print(f'{start+i:6d}  {hexs:<48}  {asc}')
    pos += 5 + blen
