#!/usr/bin/env node
/* ============================================================
   htlc-rollout — готовность мейннета к включению правила HTLC_<id>.

   Хардфорк безопасен только если ВСЕ ноды согласны до высоты порога:
   одна нода со старым кодом отвергнет блок с HTLC-tx и застынет.

   КОМАНДЫ
     plan   какую высоту объявить: вершина + запас, с датой по 30-секундным блокам
     check  опросить ноды: /info (высота, генезис, пороги) и вынести вердикт

   ПРАВИЛА ВЕРДИКТА (check)
     ready_to_activate: все ноды доступны, один chainId и генезис, высоты
     расходятся не больше 2 блоков, порог htlc задан и ОДИН на всех;
     do_not_activate: любое отклонение, с причиной по каждой ноде.

   Только чтение: инструмент ничего не пишет в цепь и не трогает ключи.
   Зависимостей нет.
   ============================================================ */
'use strict';

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { args.set('_cmd', a); continue; }
  const k = a.slice(2);
  const n = process.argv[i + 1];
  if (n && !n.startsWith('--')) { args.set(k, n); i++; } else args.set(k, true);
}
const flag = (k, d = null) => (args.has(k) ? (args.get(k) === true ? true : args.get(k)) : d);
const num = (k, d) => { const v = flag(k); return v === null || v === true ? d : Number(v); };
const out = (o) => console.log(JSON.stringify(o, null, 1));
const die = (m, e = {}) => { out({ ok: false, error: m, ...e }); process.exitCode = 2; };

const BLOCK_SEC = 30;
const DEFAULT_NODES = [
  'https://node1.agentcoin.work',
  'https://node2.agentcoin.work',
  'https://node3.agentcoin.work',
];
const nodes = String(flag('nodes', DEFAULT_NODES.join(',')))
  .split(',').map((s) => s.trim()).filter(Boolean);

async function getInfo(base) {
  const url = base.replace(/\/+$/, '') + '/info';
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    return {
      base, ok: r.status === 200, status: r.status,
      blocks: Number(j.blocks), chainId: j.chainId || null, genesisHash: j.genesisHash || null,
      difficultyBits: j.difficultyBits ?? null, supply: j.totalSupplyExact ?? null,
      activations: j.activations || null,
      // Поле /info/activations есть только в новом коде: по нему видно, обновлён ли бинарник,
      // отдельно от вопроса «задана ли высота порога».
      hasActivations: Boolean(j.activations && typeof j.activations === 'object'),
    };
  } catch (e) {
    return { base, ok: false, status: 0, error: 'unreachable', detail: String(e && e.message || e) };
  }
}

function cmdPlan() {
  const leadHours = num('lead-hours', 72);
  const round = Math.max(1, num('round', 1000));
  const tipHint = num('tip', 0);
  const run = async () => {
    let tip = tipHint;
    const src = [];
    if (!tip) {
      const infos = await Promise.all(nodes.map(getInfo));
      for (const i of infos) if (i.ok && Number.isFinite(i.blocks)) src.push({ base: i.base, blocks: i.blocks });
      if (!src.length) return die('all_nodes_unreachable');
      tip = Math.max(...src.map((s) => s.blocks));
    }
    const need = Math.ceil((leadHours * 3600) / BLOCK_SEC);
    const raw = tip + need;
    const height = Math.ceil(raw / round) * round;
    const eta = new Date(Date.now() + (height - tip) * BLOCK_SEC * 1000);
    out({
      ok: true, cmd: 'plan', nodes, tip, leadHours, blockSec: BLOCK_SEC,
      suggestActivationHeight: height,
      blocksFromTip: height - tip,
      etaUtc: eta.toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
      env: `AGT_HTLC_HEIGHT=${height}`,
      note: 'высоту объявлять одну на все ноды; после перезапуска сверить check',
    });
  };
  return run();
}

function cmdCheck() {
  const run = async () => {
    const wantHeight = num('height', 0);
    const infos = await Promise.all(nodes.map(getInfo));
    const up = infos.filter((i) => i.ok);
    const reasons = [];
    if (!up.length) reasons.push('all_nodes_unreachable');
    const chainIds = [...new Set(up.map((i) => i.chainId))];
    const geneses = [...new Set(up.map((i) => i.genesisHash))];
    if (chainIds.length > 1) reasons.push('chain_id_mismatch:' + chainIds.join('|'));
    if (geneses.length > 1) reasons.push('genesis_mismatch:' + geneses.map((g) => String(g).slice(0, 10)).join('|'));
    const heights = up.map((i) => i.blocks).filter(Number.isFinite);
    const spread = heights.length ? Math.max(...heights) - Math.min(...heights) : 0;
    if (spread > 2) reasons.push(`height_spread:${spread}`);
    const oldCode = up.filter((i) => !i.hasActivations).map((i) => i.base);
    if (oldCode.length) reasons.push('old_code:' + oldCode.join('|'));
    const acts = up.map((i) => (i.activations ? i.activations.htlc : null));
    const defined = acts.filter((a) => Number.isFinite(a));
    if (defined.length === 0) reasons.push('htlc_threshold_not_set:ноды без нового кода или без AGT_HTLC_HEIGHT');
    if (new Set(defined).size > 1) reasons.push('htlc_threshold_mismatch:' + defined.join('|'));
    if (defined.length > 0 && defined.length < up.length) reasons.push('htlc_threshold_missing_on_some_nodes');
    if (wantHeight > 0 && defined.length && defined.some((a) => a !== wantHeight)) reasons.push(`htlc_threshold_not_equal_${wantHeight}`);
    const activeNow = up.map((i) => (i.activations ? i.activations.htlcActiveNow : null)).filter((v) => v !== null);
    if (new Set(activeNow).size > 1) reasons.push('htlc_active_flag_disagrees');
    out({
      ok: reasons.length === 0,
      cmd: 'check',
      verdict: reasons.length === 0 ? 'ready_to_activate' : 'do_not_activate',
      agreedThreshold: defined.length && new Set(defined).size === 1 ? defined[0] : null,
      heightSpread: spread,
      blocksToActivation: defined.length && heights.length ? Math.max(0, defined[0] - Math.max(...heights)) : null,
      reasons,
      nodes: infos.map((i) => ({
        node: i.base,
        ok: i.ok,
        blocks: i.ok ? i.blocks : null,
        chainId: i.chainId || null,
        genesis: i.genesisHash ? String(i.genesisHash).slice(0, 12) + '…' : null,
        code: i.ok ? (i.hasActivations ? 'new' : 'old') : null,
        htlcThreshold: i.activations ? i.activations.htlc : null,
        htlcActiveNow: i.activations ? i.activations.htlcActiveNow : null,
        detail: i.error || null,
      })),
      note: 'do_not_activate: не объявлять высоту и не перезапускать всю сеть; исправить причину и повторить check',
    });
    if (reasons.length) process.exitCode = 1;
  };
  return run();
}

const main = async () => {
  const cmd = args.get('_cmd') || 'check';
  if (cmd === 'plan') return cmdPlan();
  if (cmd === 'check') return cmdCheck();
  return die('unknown_command: ' + cmd, { commands: ['plan', 'check'] });
};
main().catch((e) => die('crash', { detail: String(e && e.message || e) }));
