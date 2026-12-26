#!/usr/bin/env node
// Печатает enode-адрес локальной geth-ноды (публичный ключ из nodekey, не секрет).
// Запуск: node print-enode.cjs <внешний IP или хост> [порт p2p]
// По умолчанию порт 30399, nodekey: /opt/agentcoin-evm/data/geth/nodekey.
const fs = require('node:fs');
const crypto = require('node:crypto');

const host = process.argv[2] || process.env.PUBLIC_IP;
const port = process.argv[3] || process.env.P2P_PORT || '30399';
const keyFile = process.env.NODEKEY_FILE || '/opt/agentcoin-evm/data/geth/nodekey';

if (!host) {
  console.error('Укажите внешний IP или хост: node print-enode.cjs <IP> [порт]');
  process.exit(1);
}
if (!/^\d+$/.test(port)) {
  console.error('Порт должен быть числом');
  process.exit(1);
}

let keyHex;
try {
  keyHex = fs.readFileSync(keyFile, 'utf8').trim().replace(/^0x/i, '');
} catch (e) {
  console.error('Не удалось прочитать nodekey: ' + keyFile);
  process.exit(1);
}
if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
  console.error('nodekey имеет неверный формат');
  process.exit(1);
}

const ecdh = crypto.createECDH('secp256k1');
ecdh.setPrivateKey(Buffer.from(keyHex, 'hex'));
const pub = ecdh.getPublicKey('hex', 'uncompressed'); // 04 + X + Y
const enodeKey = pub.slice(2);
console.log('enode://' + enodeKey + '@' + host + ':' + port);
