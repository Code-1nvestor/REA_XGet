import sys
data = open(sys.argv[1], 'rb').read()
print('size:', len(data))
print('first 32 bytes:', data[:32].hex(' '))
