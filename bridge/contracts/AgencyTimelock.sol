// SPDX-License-Identifier: MIT
// AgencyTimelock — таймлок для ролей wAGT и BridgeGateway.
// Любая смена ролей или лимитов идёт через него с задержкой minDelay.
// Роли: proposer может только назначить операцию, исполнить её можно после задержки.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/governance/TimelockController.sol";

contract AgencyTimelock is TimelockController {
    /// @param minDelay задержка перед исполнением, в секундах
    /// @param proposers кто может ставить операции в очередь
    /// @param executors кто исполняет (пустой массив — любой адрес после задержки)
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors)
        TimelockController(minDelay, proposers, executors, address(0))
    {}
}
