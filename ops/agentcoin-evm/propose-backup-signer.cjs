#!/usr/bin/env node
// Запускать на ОСНОВНОМ сервере: clique.propose(адрес, true) от разблокированного сигнера,
// затем ожидание, пока адрес появится в списке сигнеров сети.
// Запуск: node propose-backup-signer.cjs 0x<адрес> [http://127.0.0.1:18545]
// Ключи не читаются и не печатаются.
const RPC_URL = process.argv[3] || process.env.AGENTCOIN_LOCAL_RPC || 'http://127.0.0.1:18545';
const raw = String(process.argv[2] || '').trim();
if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
  console.error('Использование: node propose-backup-signer.cjs 0x<адрес> [rpc-url]');
  process.exit(1);
}
const address = raw.toLowerCase();

async function rpc(method, params = []) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('RPC HTTP ' + res.status);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'RPC error');
  return json.result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getSigners() {
  const list = await rpc('clique_getSigners', ['latest']);
  return Array.isArray(list) ? list.map((a) => String(a).toLowerCase()) : [];
}

async function main() {
  const before = await getSigners();
  console.log('Сигнеры до голосования:', before.join(', ') || '—');
  if (before.includes(address)) {
    console.log('Адрес уже является сигнером:', address);
    return;
  }
  const propose = await rpc('clique_propose', [address, true]);
  console.log('Голосование отправлено (clique_propose):', propose);
  console.log('Ожидаю включения адреса в список сигнеров (до 90 секунд)...');
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    let signers;
    try {
      signers = await getSigners();
    } catch (e) {
      console.log('  проверка не удалась:', e.message);
      continue;
    }
    if (signers.includes(address)) {
      console.log('Готово. Сигнеры сейчас:', signers.join(', '));
      console.log('Адрес добавлен:', address);
      return;
    }
  }
  console.error('Адрес не появился в списке сигнеров за 90 секунд. Проверьте: systemctl status agentcoin-evm, clique_getSigners и что основной сигнер добывает блоки.');
  process.exit(1);
}

main().catch((e) => { console.error('Ошибка:', e.message || e); process.exit(1); });
