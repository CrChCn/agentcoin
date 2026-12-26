// SPDX-License-Identifier: MIT
// AgentcoinFaucet — кран нативного AGT в собственной сети Agentcoin.
// Один адрес может получить 0.01 AGT один раз. Владелец (казна) может
// приостановить выдачу, изменить сумму и вывести остаток.
// Relayer (сигнер) вызывает claimFor(recipient) и оплачивает газ, чтобы новый
// адрес с нулевым балансом тоже мог получить AGT.
pragma solidity ^0.8.24;

contract AgentcoinFaucet {
    address public owner;
    address public relayer;
    bool public paused;
    uint256 public claimAmount;
    uint256 public totalClaims;

    mapping(address => bool) public claimed;

    event Claimed(address indexed to, uint256 amount);
    event PausedSet(bool paused);
    event ClaimAmountSet(uint256 amount);
    event OwnerChanged(address indexed owner);
    event RelayerChanged(address indexed relayer);
    event Withdrawn(address indexed to, uint256 amount);

    error NotOwner();
    error NotRelayer();
    error ZeroAddress();
    error FaucetPaused();
    error AlreadyClaimed();
    error InsufficientBalance(uint256 balance, uint256 needed);
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyRelayer() {
        if (msg.sender != relayer && msg.sender != owner) revert NotRelayer();
        _;
    }

    constructor(address owner_, address relayer_) {
        if (owner_ == address(0) || relayer_ == address(0)) revert ZeroAddress();
        owner = owner_;
        relayer = relayer_;
        claimAmount = 0.01 ether;
    }

    /// @notice Получить 0.01 AGT один раз на адрес (газ платит сам получатель).
    function claim() external {
        _claim(payable(msg.sender));
    }

    /// @notice Выдать 0.01 AGT новому адресу; газ платит relayer (сигнер).
    function claimFor(address recipient) external onlyRelayer {
        if (recipient == address(0)) revert ZeroAddress();
        _claim(payable(recipient));
    }

    function _claim(address payable to) internal {
        if (paused) revert FaucetPaused();
        if (claimed[to]) revert AlreadyClaimed();
        uint256 amount = claimAmount;
        if (address(this).balance < amount) revert InsufficientBalance(address(this).balance, amount);
        claimed[to] = true;
        totalClaims += 1;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Claimed(to, amount);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setClaimAmount(uint256 amount) external onlyOwner {
        claimAmount = amount;
        emit ClaimAmountSet(amount);
    }

    function setRelayer(address relayer_) external onlyOwner {
        if (relayer_ == address(0)) revert ZeroAddress();
        relayer = relayer_;
        emit RelayerChanged(relayer_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        owner = newOwner;
        emit OwnerChanged(newOwner);
    }

    function withdraw(address payable to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (address(this).balance < amount) revert InsufficientBalance(address(this).balance, amount);
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(to, amount);
    }

    function withdrawAll(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = address(this).balance;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(to, amount);
    }

    receive() external payable {}
}
