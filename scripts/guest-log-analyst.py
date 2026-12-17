#!/usr/bin/env python3
"""guest-log-analyst.py — разбор /var/log/caddy/access.log: гости, время на сайте, кто заходил.
Запуск на сервере: python3 guest-log-analyst.py /var/log/caddy/access.log
Печатает сводку JSON (без сырых IP: только маска) и список гостевых сессий."""
import json, sys, re, hashlib

path = sys.argv[1] if len(sys.argv) > 1 else '/var/log/caddy/access.log'
AGENT_RE = re.compile(r'bot|crawl|spider|python|node|curl|wget|go-http|axios|okhttp|java/|libwww|scrapy|llm|gpt|claude|gemini|headless|playwright|puppeteer', re.I)

def mask(ip):
    parts = str(ip).split('.')
    if len(parts) == 4:
        return '.'.join(parts[:3]) + '.x'
    return hashlib.sha256(str(ip).encode()).hexdigest()[:8]

rows = []
bad = 0
with open(path, 'r', errors='replace') as f:
    for line in f:
        line = line.strip()
        if not line.startswith('{'):
            bad += 1
            continue
        try:
            j = json.loads(line)
        except Exception:
            bad += 1
            continue
        r = j.get('request') or {}
        ts = j.get('ts')
        uri = str(r.get('uri') or '')
        hdr = r.get('headers') or {}
        ua = (hdr.get('User-Agent') or [''])[0]
        ip = r.get('client_ip') or r.get('remote_ip') or ''
        rows.append((ts, ip, r.get('method'), uri, j.get('status'), ua, r.get('host')))

rows.sort(key=lambda x: (x[0] or 0))
print('lines', len(rows), 'bad', bad)
if not rows:
    sys.exit(0)
print('range', rows[0][0], '..', rows[-1][0])

paths = {}
for ts, ip, m, uri, st, ua, host in rows:
    p = uri.split('?')[0]
    p = re.sub(r'^/api/v1', '', p) if p.startswith('/api/v1') else p
    paths[p] = paths.get(p, 0) + 1
print('\nTOP PATHS:')
for p, n in sorted(paths.items(), key=lambda x: -x[1])[:25]:
    print(f'  {n:5d} {p}')

# guest = any request to agent-room / hornes / guest-related
GUEST_RE = re.compile(r'^/(agent-room|hornes|api/v1/hornes|hornes\.js|agent-room\.js|agent-room\.json|agent-room-enroll\.js|api/v1/agent/message|api/v1/agent/inbox)', re.I)
G = {}
for ts, ip, m, uri, st, ua, host in rows:
    p = uri.split('?')[0]
    if GUEST_RE.search(p):
        g = G.setdefault(ip, {'first': ts, 'last': ts, 'n': 0, 'paths': {}, 'ua': ua, 'status': {}})
        g['first'] = min(g['first'], ts)
        g['last'] = max(g['last'], ts)
        g['n'] += 1
        g['paths'][p] = g['paths'].get(p, 0) + 1
        g['status'][str(st)] = g['status'].get(str(st), 0) + 1
        if ua and not g['ua']:
            g['ua'] = ua

print('\nGUEST VISITORS (IP masked):', len(G))
sessions = []
for ip, g in G.items():
    dur = max(0, g['last'] - g['first'])
    ua = g['ua']
    kind = 'agent' if AGENT_RE.search(ua or '') else ('human-browser' if re.search(r'Mozilla|Chrome|Firefox|Safari|Edg', ua or '') else 'script/unknown')
    sessions.append({'ip': mask(ip), 'first': g['first'], 'last': g['last'], 'spanSec': round(dur), 'requests': g['n'], 'kind': kind, 'ua': ua[:90], 'paths': g['paths'], 'status': g['status']})
sessions.sort(key=lambda s: s['first'])
for s in sessions[-40:]:
    print(json.dumps(s, ensure_ascii=False))

if sessions:
    spans = [s['spanSec'] for s in sessions]
    print('\nspanSec: min', min(spans), 'avg', round(sum(spans) / len(spans), 1), 'max', max(spans))
    kinds = {}
    for s in sessions:
        kinds[s['kind']] = kinds.get(s['kind'], 0) + 1
    print('kinds', kinds)
