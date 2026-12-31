#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Adds the /services -> /services.html route to /etc/caddy/Caddyfile on agentcoin.work.

The route goes inside the `agentcoin.work` site block, before `handle /mine`
(same place as the alias pages). Idempotent: does nothing if `handle /services {`
already exists. A backup of the Caddyfile is written next to it.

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

with io.open(PATH, encoding="utf-8") as f:
    s = f.read()

if "handle /services {" in s:
    print("already present")
    sys.exit(0)

i = s.find(ANCHOR)
if i < 0:
    sys.exit("anchor not found: handle /mine {")

root = ROOT if isinstance(ROOT, type(u"")) else ROOT.decode("utf-8")
block = (
    u"\t\t# Service Network: /services -> /services.html\n"
    u"\t\thandle /services {\n"
    u"\t\t\troot * %s\n"
    u"\t\t\trewrite * /services.html\n"
    u"\t\t\tfile_server\n"
    u"\t\t}\n"
) % root

out = s[:i] + block + s[i:]
backup = PATH + ".bak-services-" + time.strftime("%Y%m%d-%H%M%S")
shutil.copy2(PATH, backup)
with io.open(PATH, "w", encoding="utf-8") as f:
    f.write(out)
print("inserted before line %d; backup %s" % (s[:i].count("\n") + 1, backup))
