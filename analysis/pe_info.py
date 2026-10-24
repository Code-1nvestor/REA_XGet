import struct
for name in ['XGet.exe', 'MyUIPlugin', 'cookies.dll']:
    d = open('D:/Program Files (x86)/Aigosoft/XGet/' + name, 'rb').read()
    print('=====', name, len(d))
    e_lfanew = struct.unpack('<I', d[0x3c:0x40])[0]
    machine, nsec = struct.unpack('<HH', d[e_lfanew+4:e_lfanew+8])
    print('machine=%x sections=%d' % (machine, nsec))
    sec_off = e_lfanew + 24 + struct.unpack('<H', d[e_lfanew+20:e_lfanew+22])[0]
    for i in range(nsec):
        s = d[sec_off+i*40:sec_off+(i+1)*40]
        nm = s[:8].rstrip(b'\x00').decode('latin1')
        vsz, va, rsz = struct.unpack('<III', s[8:20])
        print(f'  {nm:10s} vsize={vsz:8d} vaddr=0x{va:06x} rawsz={rsz:8d}')
