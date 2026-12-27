// SPDX-License-Identifier: MIT
// AgentWalletFactory — открытое создание умного кошелька агента.
// Один адрес-владелец получает один кошелёк; соль передаёт создатель.
pragma solidity ^0.8.24;

import "./AgentWallet.sol";

contract AgentWalletFactory {
    mapping(address => address) public walletOf;

    event WalletCreated(address indexed owner, address indexed wallet, bytes32 salt);

    error WalletExists(address owner, address wallet);
    error ZeroAddress();

    function createWallet(bytes32 salt) external returns (address wallet) {
        address existing = walletOf[msg.sender];
        if (existing != address(0)) revert WalletExists(msg.sender, existing);
        wallet = address(new AgentWallet{salt: salt}(msg.sender));
        walletOf[msg.sender] = wallet;
        emit WalletCreated(msg.sender, wallet, salt);
    }

    function walletFor(address owner) external view returns (address) {
        if (owner == address(0)) revert ZeroAddress();
        return walletOf[owner];
    }
}
