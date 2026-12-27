// SPDX-License-Identifier: MIT
// Заглушки для локального теста AgentEscrow (не для деплоя):
//   RejectEthParty — контракт, который не принимает ETH, но умеет вызывать эскроу;
//   BlockingToken — токен с чёрным списком адресов, как USDC Circle.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IAgentEscrowTestCalls {
    function createDeal(address seller, address token, uint256 amount, uint64 deadline, bytes32 invoiceId)
        external
        payable
        returns (uint256);
    function release(uint256 dealId) external;
    function claim(uint256 dealId) external;
    function openDispute(uint256 dealId, bytes32 reason) external;
    function withdrawPayout(address token, address to) external;
}

contract RejectEthParty {
    receive() external payable {
        revert("no eth");
    }

    function createEthDeal(address escrow, address seller, uint64 deadline, bytes32 invoiceId)
        external
        payable
        returns (uint256)
    {
        return IAgentEscrowTestCalls(escrow).createDeal{value: msg.value}(
            seller, address(0), msg.value, deadline, invoiceId
        );
    }

    function releaseDeal(address escrow, uint256 dealId) external {
        IAgentEscrowTestCalls(escrow).release(dealId);
    }

    function claimDeal(address escrow, uint256 dealId) external {
        IAgentEscrowTestCalls(escrow).claim(dealId);
    }

    function openDisputeDeal(address escrow, uint256 dealId, bytes32 reason) external {
        IAgentEscrowTestCalls(escrow).openDispute(dealId, reason);
    }

    function pull(address escrow, address token, address to) external {
        IAgentEscrowTestCalls(escrow).withdrawPayout(token, to);
    }
}

contract BlockingToken is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blocking Token", "BLK") {}

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[to], "blocked");
        super._update(from, to, value);
    }
}

contract RejectingTransferToken is ERC20 {
    mapping(address => bool) public rejecting;

    constructor() ERC20("Rejecting Token", "REJ") {}

    function setRejecting(address account, bool value) external {
        rejecting[account] = value;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (rejecting[to]) return false;
        return super.transfer(to, value);
    }
}
