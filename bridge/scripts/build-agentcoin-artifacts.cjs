// Сборка артефактов для сети Agentcoin (EVM London) без Cancun-опкодов.
// OpenZeppelin 5.6.1 в utils/Bytes.sol использует mcopy (Cancun), но ARC
// вызывает из Strings только toString/toHexString, а не equal. На время сборки
// Bytes.sol заменяется минимальной заглушкой и сразу восстанавливается.
// Запуск: node scripts/build-agentcoin-artifacts.cjs
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const bytesPath = path.join(root, 'node_modules', '@openzeppelin', 'contracts', 'utils', 'Bytes.sol');
const original = fs.readFileSync(bytesPath, 'utf8');
const stub = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library Bytes {
    function equal(bytes memory a, bytes memory b) internal pure returns (bool) {
        return a.length == b.length && keccak256(a) == keccak256(b);
    }
}
`;
try {
  fs.writeFileSync(bytesPath, stub);
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'node_modules', 'hardhat', 'internal', 'cli', 'cli.js'), 'compile', '--config', 'hardhat.agentcoin.config.cjs'],
    { cwd: root, stdio: 'inherit', env: { ...process.env, HARDHAT_DISABLE_TELEMETRY_PROMPT: 'true' } }
  );
  process.exitCode = result.status ?? 1;
} finally {
  fs.writeFileSync(bytesPath, original);
}
