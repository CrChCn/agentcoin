#!/usr/bin/env python3
"""Adds extensionless aliases for /dex, /get-agt, /sim, /net-live, /swap-calc
to /etc/caddy/Caddyfile on agentcoin.work (before `handle /mine`).
Usage on node1: python3 caddy-alias-pages.py && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
Idempotent: does nothing if `handle /dex {` already exists."""
import shutil, sys

P = '/etc/caddy/Caddyfile'
s = open(P, encoding='utf-8').read()
if 'handle /dex {' in s:
    print('already present')
    sys.exit(0)
anchor = '\t\thandle /mine {\n'
i = s.find(anchor)
if i < 0:
    print('anchor not found')
    sys.exit(1)
blocks = ''
for p, f in [('/dex', '/dex.html'), ('/get-agt', '/get-agt.html'), ('/sim', '/sim.html'), ('/net-live', '/net-live.html'), ('/swap-calc', '/swap-calc.html')]:
    blocks += '\t\thandle %s {\n\t\t\troot * /srv/agentcoin-empire/current\n\t\t\trewrite * %s\n\t\t\tfile_server\n\t\t}\n' % (p, f)
shutil.copy2(P, P + '.bak-20261215-aliases')
s2 = s[:i] + blocks + s[i:]
open(P, 'w', encoding='utf-8').write(s2)
print('inserted before line', s[:i].count('\n') + 1)
