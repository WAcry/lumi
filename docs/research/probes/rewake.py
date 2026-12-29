import sys, urllib.request
sys.stdin.read()
r = urllib.request.urlopen(sys.argv[1] + "/rewake", timeout=100).read().decode()
if r: sys.stderr.write(r); sys.exit(2)
