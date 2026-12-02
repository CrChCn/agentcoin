/* AGENTCOIN · живая карта сети: сфера-ядро + ноды-спутники.
   API: window.AgentMap.update([{host,label,blocks,tip,fresh,peers,genOk}]) */
(function () {
  var cv = document.getElementById('nodemap');
  if (!cv) return;
  var tip = document.getElementById('nodemap-tip');
  var info = document.getElementById('nodemap-info');
  var ctx = cv.getContext('2d');
  var W = 0, H = 0, DPR = 1;
  var nodes = [];
  // пиры сети — не привязаны к ноде, поэтому живут отдельным кольцом вокруг ядра
  var peers = [];
  var hover = null, pinned = null;
  var t0 = Date.now();
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    var r = cv.getBoundingClientRect();
    W = Math.max(300, r.width); H = 420;
    cv.width = W * DPR; cv.height = H * DPR;
    cv.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }
  window.addEventListener('resize', resize);
  resize();

  function shortHost(h) {
    return String(h).replace('.agentcoin.work', '').replace('https://', '').replace('http://', '');
  }

  window.AgentMap = {
    update: function (items) {
      var now = Date.now();
      var seen = {};
      (items || []).forEach(function (it, i) {
        var k = it.host;
        seen[k] = true;
        var ex = null;
        for (var j = 0; j < nodes.length; j++) if (nodes[j].host === k) ex = nodes[j];
        if (!ex) {
          ex = { host: k, ang: (i / Math.max(1, items.length)) * Math.PI * 2, born: now };
          nodes.push(ex);
        }
        ex.label = it.label; ex.blocks = it.blocks; ex.tip = it.tip;
        ex.fresh = it.fresh; ex.peers = it.peers; ex.genOk = it.genOk; ex.idx = i;
      });
      nodes = nodes.filter(function (n) { return seen[n.host]; });
    },
    // /api/v1/network/peers → [{url, direction}] — реальные WS-соседи, включая
    // гостей за NAT, которые сами дозвонились (раньше карта обещала их, но не рисовала).
    updatePeers: function (list) {
      var old = {};
      peers.forEach(function (p) { old[p.url] = p; });
      peers = (list || []).slice(0, 32).map(function (p, i) {
        var url = p && p.url ? String(p.url) : '';
        return {
          url: url, dir: (p && p.direction === 'out') ? 'out' : 'in',
          httpOk: p ? p.httpOk : null,
          state: (p && p.state) || null,
          label: url.replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
          a: old[url] ? old[url].a : (i / Math.max(1, list.length)) * Math.PI * 2
        };
      });
    }
  };

  function nodePos(n, t) {
    var cx = W / 2, cy = H / 2;
    var R = Math.min(W, H) * 0.36;
    var a = n.ang + t * 0.00012 * (n.idx % 2 ? -1 : 1);
    var lane = (n.idx % 3) * 14;
    return { x: cx + Math.cos(a) * (R + lane), y: cy + Math.sin(a) * (R + lane) * 0.52, a: a };
  }

  function color(n) {
    if (n.blocks == null) return '#5b6b7d';
    if (n.fresh === false) return '#ff5c7a';
    return '#39d98a';
  }

  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    var cx = W / 2, cy = H / 2;
    var R0 = Math.min(W, H) * 0.11;
    // связи
    for (var i = 0; i < nodes.length; i++) {
      var p = nodePos(nodes[i], t);
      var pulse = 0.25 + 0.15 * Math.sin(t * 0.003 + i);
      ctx.strokeStyle = 'rgba(247,147,26,' + pulse.toFixed(2) + ')';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 5]);
      ctx.lineDashOffset = -t * 0.01;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(p.x, p.y); ctx.stroke();
      ctx.setLineDash([]);
    }
    // орбиты
    ctx.strokeStyle = 'rgba(125,147,168,0.18)';
    for (var l = 0; l < 3; l++) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.min(W, H) * 0.36 + l * 14, (Math.min(W, H) * 0.36 + l * 14) * 0.52, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    // сфера-ядро
    var g = ctx.createRadialGradient(cx - R0 * 0.35, cy - R0 * 0.35, R0 * 0.1, cx, cy, R0);
    g.addColorStop(0, '#ffe1b0'); g.addColorStop(0.45, '#f7931a'); g.addColorStop(1, '#7a3f00');
    ctx.save();
    ctx.shadowColor = 'rgba(247,147,26,0.55)'; ctx.shadowBlur = 42;
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, R0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    if (!reduced) {
      ctx.strokeStyle = 'rgba(255,225,176,0.5)'; ctx.lineWidth = 1.4;
      for (var k = 0; k < 3; k++) {
        var rot = t * 0.00025 * (k + 1) + k;
        ctx.beginPath();
        ctx.ellipse(cx, cy, R0 * 1.25, R0 * 0.45, rot, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.fillStyle = '#0b0f14';
    ctx.font = '700 11px system-ui,sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('AGT', cx, cy + 0.5);
    // пиры: золото — дозвонились мы, зелёный — дозвонились к нам
    var prx = R0 * 2.5, pry = R0 * 1.5;
    if (peers.length) {
      ctx.strokeStyle = 'rgba(57,217,138,0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(cx, cy, prx, pry, 0, 0, Math.PI * 2); ctx.stroke();
    }
    for (var pi = 0; pi < peers.length; pi++) {
      var ppr = peers[pi];
      var ppx = cx + Math.cos(ppr.a) * prx, ppy = cy + Math.sin(ppr.a) * pry;
      var pc = ppr.httpOk === false ? 'rgba(255,92,122,0.95)' : (ppr.dir === 'in' ? 'rgba(57,217,138,0.95)' : 'rgba(232,185,35,0.95)');
      ctx.fillStyle = pc;
      ctx.beginPath(); ctx.arc(ppx, ppy, 2.6, 0, Math.PI * 2); ctx.fill();
      if (ppr.label && peers.length <= 8) {
        ctx.fillStyle = 'rgba(125,147,168,0.8)';
        ctx.font = '9px Consolas,monospace';
        ctx.fillText(ppr.label, ppx, ppy + 12);
      }
    }
    // счётчик пиров
    var inN = 0, outN = 0;
    for (var pc2 = 0; pc2 < peers.length; pc2++) { if (peers[pc2].dir === 'in') inN++; else outN++; }
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(125,147,168,0.85)';
    ctx.font = '11px Consolas,monospace';
    var verN = 0; for (var vc = 0; vc < peers.length; vc++) if (peers[vc].httpOk !== false) verN++;
    ctx.fillText('нод: ' + nodes.length + ' · каналов: ' + peers.length + ' · адреса отвечают: ' + verN, 12, 18);
    if (!nodes.length && !peers.length) {
      ctx.fillStyle = '#ff5c7a';
      ctx.fillText('данные ещё не пришли — карта ждёт /api/v1/network/nodes', 12, 36);
    }
    ctx.textAlign = 'center';
    // ноды
    for (var m = 0; m < nodes.length; m++) {
      (function (n) {
        var q = nodePos(n, t);
        var age = Math.min(1, (Date.now() - n.born) / 900);
        var r = (n === hover || n === pinned ? 15 : 11) * (0.4 + 0.6 * age);
        var c = color(n);
        var gg = ctx.createRadialGradient(q.x - r * 0.3, q.y - r * 0.3, r * 0.1, q.x, q.y, r);
        gg.addColorStop(0, '#ffffff'); gg.addColorStop(0.35, c); gg.addColorStop(1, 'rgba(0,0,0,0.35)');
        ctx.save();
        ctx.shadowColor = c; ctx.shadowBlur = (n === hover || n === pinned) ? 26 : 12;
        ctx.fillStyle = gg;
        ctx.globalAlpha = 0.25 + 0.75 * age;
        ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#d7e2ee';
        ctx.font = '12px system-ui,sans-serif';
        ctx.fillText(shortHost(n.host), q.x, q.y + r + 12);
        ctx.fillStyle = '#7d93a8';
        ctx.font = '11px Consolas,monospace';
        ctx.fillText(n.blocks != null ? ('#' + n.blocks) : '…', q.x, q.y + r + 26);
        // спутники-пиры
        var sp = Math.min(8, n.peers || 0);
        for (var s = 0; s < sp; s++) {
          var sa = t * 0.001 + s * (Math.PI * 2 / Math.max(1, sp));
          var sx = q.x + Math.cos(sa) * (r + 9), sy = q.y + Math.sin(sa) * (r + 9);
          ctx.fillStyle = 'rgba(57,217,138,0.85)';
          ctx.beginPath(); ctx.arc(sx, sy, 2.2, 0, Math.PI * 2); ctx.fill();
        }
        n._x = q.x; n._y = q.y; n._r = r;
      })(nodes[m]);
    }
    if (!reduced) requestAnimationFrame(function () { draw(Date.now() - t0); });
  }
  // Bootstrap-источники — только публичные FQDN. При старте список
  // расширяется с сервера (/peers/meta); приват/тейлнет отбрасывается здесь же.
  var SEEDS = [
    ['node1.agentcoin.work', 'Hetzner · Nuremberg (nbg1)'],
    ['node2.agentcoin.work', 'Hetzner · Falkenstein (fsn1)'],
    ['node3.agentcoin.work', 'DigitalOcean · Frankfurt (fra1)']
  ];
  function mapPubHost(h) {
    h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h === '::1') return false;
    if (/\.ts\.net$/.test(h) || /\.tailscale\.net$/.test(h)) return false;
    if (/(^|\.)(local|internal|lan|home)$/.test(h)) return false;
    var m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      var a = +m[1], b = +m[2];
      if (a === 10 || a === 127 || a === 0) return false;
      if (a === 169 && b === 254) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 192 && b === 168) return false;
      if (a === 100 && b >= 64 && b <= 127) return false;
      if (a >= 224) return false;
    }
    return true;
  }
  SEEDS = SEEDS.filter(function (sd) { return mapPubHost(sd[0]); });
  try {
    fetch('/api/v1/peers/meta', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (meta) {
      if (!meta || typeof meta !== 'object') return;
      Object.keys(meta).forEach(function (u) {
        var mm = String(u).match(/^https?:\/\/([^/:]+)/i);
        if (!mm || !mapPubHost(mm[1])) return;
        var known = SEEDS.some(function (sd) { return sd[0] === mm[1]; });
        if (!known && SEEDS.length < 6) SEEDS.push([mm[1], mm[1]]);
      });
    }).catch(function () {});
  } catch (e) {}
  function norm(host, label, j) {
    if (!j) return { host: host, label: label, blocks: null, tip: '', fresh: null, peers: null, genOk: null };
    return {
      host: host, label: label, blocks: j.blocks, tip: j.tipHash || '',
      fresh: j.fresh,
      peers: (j.p2p && j.p2p.peer_count != null) ? j.p2p.peer_count : (j.wsPeers != null ? j.wsPeers : null),
      genOk: j.genesisHash ? true : null
    };
  }
  // 2026-11-14: карта питается АГРЕГАТОРОМ node1 (/api/v1/network/nodes),
  // а не прямыми опросами нод — иначе CORS/429/протухшие вьюхи красят сеть в красное.
  // Один запрос на тик вместо трёх; при ошибке держим прошлый кадр (без мигания в серое).
  function poll() {
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 9000);
    fetch('/api/v1/network/nodes', { cache: 'no-store', signal: ctl.signal }).then(function (r) {
      clearTimeout(to);
      return r.json();
    }).then(function (net) {
      var rows = (net && net.nodes) || [];
      var items = rows.map(function (n, i) {
        var age = (n.tipAgeSec == null) ? null : n.tipAgeSec;
        var fr = (typeof n.fresh === 'boolean') ? n.fresh
          : (n.reachable === false ? false : (age == null ? null : age < 300));
        return {
          host: n.name, label: n.name,
          blocks: (n.blocks == null ? null : n.blocks), tip: n.tipHash || '',
          fresh: fr, peers: null, genOk: null, idx: i
        };
      });
      window.AgentMap.update(items);
    }).catch(function () { /* держим прошлый кадр */ });
  }
  function pollPeers() {
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 9000);
    fetch('/api/v1/network/peers', { cache: 'no-store', signal: ctl.signal }).then(function (r) {
      clearTimeout(to); return r.json();
    }).then(function (d) {
      var list = (d && d.peers) || [];
      window.AgentMap.updatePeers(list);
    }).catch(function () { /* держим прошлое кольцо */ });
  }
  poll();
  pollPeers();
  setInterval(poll, 15000);
  setInterval(pollPeers, 20000);
  draw(0);
  if (reduced) setInterval(function () { draw(Date.now() - t0); }, 2000);

  function pick(mx, my) {
    var best = null, bd = 1e9;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n._x == null) continue;
      var d = Math.hypot(n._x - mx, n._y - my);
      if (d < (n._r + 14) && d < bd) { bd = d; best = n; }
    }
    return best;
  }
  function evtPos(e) {
    var r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  cv.addEventListener('mousemove', function (e) {
    var q = evtPos(e);
    hover = pick(q.x, q.y);
    cv.style.cursor = hover ? 'pointer' : 'default';
    if (hover && tip) {
      tip.style.display = 'block';
      tip.style.left = (q.x + 16) + 'px';
      tip.style.top = (q.y + 12) + 'px';
      tip.innerHTML = '<b>' + hover.host + '</b><br>высота: ' + (hover.blocks != null ? hover.blocks : '…') +
        '<br>tip: ' + (hover.tip ? String(hover.tip).slice(0, 16) + '…' : '…') +
        '<br>статус: ' + (hover.fresh === false ? 'STALE' : hover.fresh ? 'fresh ✓' : '…') +
        '<br>пиры: ' + (hover.peers != null ? hover.peers : '…');
    } else if (tip) tip.style.display = 'none';
  });
  cv.addEventListener('mouseleave', function () { hover = null; if (tip) tip.style.display = 'none'; });
  cv.addEventListener('click', function (e) {
    var q = evtPos(e);
    pinned = pick(q.x, q.y);
    if (pinned && info) {
      info.style.display = 'block';
      info.innerHTML = '<b>' + pinned.host + '</b> <span class="dim">' + (pinned.label || '') + '</span><br>' +
        'высота <span class="mono">#' + (pinned.blocks != null ? pinned.blocks : '…') + '</span> · ' +
        'tip <span class="mono">' + (pinned.tip ? String(pinned.tip).slice(0, 16) + '…' : '…') + '</span><br>' +
        'статус: ' + (pinned.fresh === false ? '<span class="bad">STALE</span>' : pinned.fresh ? '<span class="ok">fresh ✓</span>' : '…') +
        ' · пиры: ' + (pinned.peers != null ? pinned.peers : '…') +
        ' · genesis: ' + (pinned.genOk === true ? '<span class="ok">пин ✓</span>' : pinned.genOk === false ? '<span class="bad">MISMATCH</span>' : '…');
    } else if (info) info.style.display = 'none';
  });
})();
