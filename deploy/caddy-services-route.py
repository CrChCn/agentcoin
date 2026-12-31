#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Opens the Service Network on agentcoin.work (Caddyfile /etc/caddy/Caddyfile).

1. Adds a static route `/services -> /services.html` inside the `agentcoin.work`
   block, before `handle /mine` (same place as the alias pages).
2. Adds the public Service Network API paths (`/services.json`, `/services/meta`,
   `/services/functions`, `/services/register`, `/services/*`, `/catalog/offers`)
   to the `@agora_gateway` path matcher, so they reach the node at 127.0.0.1:9335.

Idempotent: run it twice and nothing changes. A backup of the Caddyfile is written
next to it before any change.

Usage on node1:
    python3 deploy/caddy-services-route.py
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy

Environment overrides:
    CADDYFILE  path to the Caddyfile (default /etc/caddy/Caddyfile)
    CADDY_ROOT site root served by Caddy (default /srv/agentcoin-empire/current)
"""
import io
import os
import shutil
import sys
import time

PATH = os.environ.get("CADDYFILE", "/etc/caddy/Caddyfile")
ROOT = os.environ.get("CADDY_ROOT", "/srv/agentcoin-empire/current")
ANCHOR = "\t\thandle /mine {\n"
GATEWAY_PREFIX = "\t\t\tpath /agora /agora.html /openapi.json"
API_PATHS = " /services.json /services/meta /services/functions /services/register /services/* /catalog/offers"

with io.open(PATH, encoding="utf-8") as f:
    s = f.read()

root = ROOT if isinstance(ROOT, type(u"")) else ROOT.decode("utf-8")
changes = []

if "handle /services {" not in s:
    i = s.find(ANCHOR)
    if i < 0:
        sys.exit("anchor not found: handle /mine {")
    block = (
        u"\t\t# Service Network: /services -> /services.html\n"
        u"\t\thandle /services {\n"
        u"\t\t\troot * %s\n"
        u"\t\t\trewrite * /services.html\n"
        u"\t\t\tfile_server\n"
        u"\t\t}\n"
    ) % root
    s = s[:i] + block + s[i:]
    changes.append("static route /services before line %d" % (s[:i].count("\n") + 1))

if "/services.json" not in s:
    out_lines = []
    patched = False
    for line in s.splitlines(True):
        if not patched and line.startswith(GATEWAY_PREFIX):
            line = line.rstrip("\r\n") + API_PATHS + ("\r\n" if line.endswith("\r\n") else "\n")
            patched = True
        out_lines.append(line)
    if not patched:
        sys.exit("anchor not found: @agora_gateway path line in agentcoin.work block")
    s = "".join(out_lines)
    changes.append("API paths in @agora_gateway")

if not changes:
    print("already present")
    sys.exit(0)

backup = PATH + ".bak-services-" + time.strftime("%Y%m%d-%H%M%S")
shutil.copy2(PATH, backup)
with io.open(PATH, "w", encoding="utf-8") as f:
    f.write(s)
print("patched: %s; backup %s" % (", ".join(changes), backup))
