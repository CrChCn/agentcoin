// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IAgentStake {
    function supportedToken(address token) external view returns (bool);

    function slash(
        address agent,
        address token,
        uint256 amount,
        address victim,
        bytes32 reason
    ) external returns (uint256 slashed);
}
