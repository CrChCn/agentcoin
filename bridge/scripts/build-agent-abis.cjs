// Экспорт ABI контрактов слоя доверия из artifacts в bridge/abis/*.json.
// Запуск: cd bridge && node scripts/build-agent-abis.cjs
// Сначала должен быть выполнен compile (например, через test-agent-protocol.cjs).
const fs = require('node:fs');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..');
const names = ['AgentWallet', 'AgentWalletFactory', 'AgentStake', 'AgentReputationRegistry', 'AgentEscrow'];

fs.mkdirSync(path.join(BRIDGE, 'abis'), { recursive: true });
for (const name of names) {
  const artifactPath = path.join(BRIDGE, 'artifacts', 'contracts', `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`нет ${artifactPath} — сначала скомпилируй контракты`);
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  if (!Array.isArray(artifact.abi)) throw new Error(`в ${artifactPath} нет ABI`);
  const outPath = path.join(BRIDGE, 'abis', `${name}.json`);
  fs.writeFileSync(outPath, JSON.stringify(artifact.abi, null, 2) + '\n');
  console.log(`${name}: ${artifact.abi.length} записей -> ${path.relative(BRIDGE, outPath)}`);
}
