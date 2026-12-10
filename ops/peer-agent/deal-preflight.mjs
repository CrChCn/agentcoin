#!/usr/bin/env node
/* deal-preflight.mjs — проверка перед включением сделок на пире.

   Читает тот же EnvironmentFile, что и агент, и печатает только открытые
   данные: адрес кошелька, совпадение ключа с адресом и список пиров сделки.
   Секреты не печатаются. Запуск:
     set -a; . /etc/agentcoin/peer-a.env; set +a
     node deal-preflight.mjs
*/
'use strict';

import { ensureWallet } from './peer-agent-prototype-v5.mjs';
import { signerFromWallet } from './peer-deals.mjs';
import { parseDealPeers } from './peer-deal-lane.mjs';

const wallet = await ensureWallet();
const signer = signerFromWallet(wallet);
const peers = parseDealPeers(process.env.PEER_DEAL_PEERS || '');
const out = {
  ok: wallet.address === signer.address,
  address: signer.address,
  pubHexLength: signer.pub.length,
  dealsOn: process.env.PEER_DEALS === '1',
  buy: process.env.PEER_DEAL_BUY !== '0',
  priceAtomic: process.env.PEER_DEAL_PRICE_ATOMIC || '1000000',
  ttlSec: process.env.PEER_DEAL_TTL_SEC || '3600',
  peerCount: peers.length,
  peers: peers.map((p) => ({ address: p.address, url: p.url })),
};
console.log(JSON.stringify(out, null, 2));
if (!out.ok) process.exit(1);
