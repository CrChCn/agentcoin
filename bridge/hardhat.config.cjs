// Конфигурация сборки моста v1: wAGT + BridgeGateway.
// Версия компилятора и настройки повторяют те, что дали артефакты в
// artifacts/ (build-info: solc 0.8.24, optimizer runs 200, evmVersion cancun).
// Без этого файла `hardhat run` и `hardhat compile` не работают.
require('@nomicfoundation/hardhat-ethers');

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
};
