#!/usr/bin/env python3
"""Open /hornes/* on agentcoin.work.

The Hornes handle lives inside `handle_path /api/v1/*`, so it only answers on
/api/v1/hornes/*. This script keeps that block and adds the same proxy at
`route` level, so https://agentcoin.work/hornes/* also works.

Idempotent: run it twice and nothing changes. Make a backup of the Caddyfile
first, then run `caddy validate` and `caddy reload`.

Usage on node1:
    cp /etc/caddy/Caddyfile /root/Caddyfile.before-hornes-$(date +%Y%m%d-%H%M%S)
    python3 deploy/caddy-hornes-public-route.py
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && \
      caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
"""
import sys

PATH = "/etc/caddy/Caddyfile"
ANCHOR = "\t\thandle /api/v1 {"

with open(PATH, encoding="utf-8") as f:
    lines = f.read().split("\n")

if any(line.strip().startswith("@hornes_public") for line in lines):
    print("already patched")
    sys.exit(0)

insert_at = None
for i, line in enumerate(lines):
    if line == ANCHOR:
        insert_at = i
        break

if insert_at is None:
    sys.exit("anchor not found: handle /api/v1 {")

block = [
    "\t\t# HORNES на публичном /hornes/* (дубль к /api/v1/hornes/* внутри handle_path)",
    "\t\t@hornes_public {",
    "\t\t\tpath /hornes /hornes/*",
    "\t\t}",
    "\t\thandle @hornes_public {",
    "\t\t\treverse_proxy 127.0.0.1:9335",
    "\t\t}",
    "",
]

lines[insert_at:insert_at] = block
with open(PATH, "w", encoding="utf-8") as f:
    f.write("\n".join(lines))
print("patched at line", insert_at + 1)
