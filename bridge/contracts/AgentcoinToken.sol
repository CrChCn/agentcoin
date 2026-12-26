// SPDX-License-Identifier: MIT
// AgentcoinToken — стандартный ERC-20 для сети Agentcoin (chainId 210000000).
// Выпуск новых токенов — только адресом с MINTER_ROLE (казна).
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";

contract AgentcoinToken is ERC20, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    constructor(
        string memory name_,
        string memory symbol_,
        uint256 initialSupply,
        address recipient,
        address admin
    ) ERC20(name_, symbol_) {
        require(recipient != address(0), "BadRecipient");
        require(admin != address(0), "BadAdmin");
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
        if (initialSupply > 0) _mint(recipient, initialSupply);
    }

    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        _mint(to, amount);
    }
}
