// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IAgentReputationRegistry {
    function recordCompletion(
        uint256 dealId,
        address buyer,
        address seller,
        address token,
        uint256 amount
    ) external returns (uint256 id);

    function recordDispute(
        uint256 dealId,
        address buyer,
        address seller,
        address token,
        uint256 amount,
        bool sellerWon
    ) external returns (uint256 id);
}
