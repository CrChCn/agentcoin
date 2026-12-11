// Конфигурация сборки моста v1: wAGT + BridgeGateway.
// Версия компилятора и настройки повторяют те, что дали артефакты в
// artifacts/ (build-info: solc 0.8.24, optimizer runs 200, evmVersion cancun).
//
// Внешние сети:
//   DEPLOYER_KEY — ключ деплоера (только из окружения, никогда в файле);
//   BASE_RPC_URL — по умолчанию https://mainnet.base.org;
//   BASE_SEPOLIA_RPC_URL — по умолчанию https://sepolia.base.org.
// Без DEPLOYER_KEY сеть читается, но подписать транзакцию нельзя.
require('@nomicfoundation/hardhat-ethers');

const KEY = process.env.DEPLOYER_KEY || '';
const accounts = KEY ? [KEY] : [];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: '0.8.24',
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
    },
  },
  paths: {
    sources: './contracts',
    cache: './cache',
    artifacts: './artifacts',
  },
  networks: {
    base: {
      url: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
      chainId: 8453,
      accounts,
    },
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org',
      chainId: 84532,
      accounts,
    },
  },
};
