// Сборка контрактов для собственной сети Agentcoin (EVM London: geth 1.13.15 Clique).
// Отдельные каталоги, чтобы не заменить артефакты Base (evmVersion cancun).
// Запуск: HARDHAT_DISABLE_TELEMETRY_PROMPT=true node node_modules/hardhat/internal/cli/cli.js compile --config hardhat.agentcoin.config.cjs
module.exports = {
  solidity: {
    version: '0.8.24',
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'london',
    },
  },
  paths: {
    sources: './contracts',
    cache: './cache-agentcoin',
    artifacts: './artifacts-agentcoin',
  },
};
