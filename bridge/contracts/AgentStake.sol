// SPDX-License-Identifier: MIT
// AgentStake — залог агента с потерей части залога при проигранном споре.
//
// Агент вносит поддерживаемый ERC-20 (wAGT, USDC) и получает право вывода
// только после периода ожидания. Роль SLASHER_ROLE выдаётся эскроу: при
// решении спора в пользу покупателя эскроу списывает часть залога продавца
// и переводит её покупателю. Если залога не хватает, списывается остаток.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract AgentStake is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant SLASHER_ROLE = keccak256("SLASHER_ROLE");

    uint64 public immutable cooldown;
    address public treasury;

    mapping(address => bool) public supportedToken;
    mapping(address => mapping(address => uint256)) public stakeOf; // agent => token => amount
    mapping(address => mapping(address => uint256)) public pendingWithdraw;
    mapping(address => mapping(address => uint64)) public withdrawAt;

    event TokenSet(address indexed token, bool allowed);
    event Staked(address indexed agent, address indexed token, uint256 amount, uint256 total);
    event WithdrawRequested(address indexed agent, address indexed token, uint256 amount, uint64 withdrawAt);
    event Withdrawn(address indexed agent, address indexed token, uint256 requested, uint256 paid);
    event Slashed(
        address indexed agent,
        address indexed token,
        uint256 amount,
        address indexed victim,
        bytes32 reason
    );
    event TreasuryChanged(address treasury);

    error ZeroAddress();
    error TokenNotSupported(address token);
    error BadAmount();
    error BadCooldown();
    error PendingWithdrawExists(uint256 amount);
    error NothingToWithdraw();
    error CooldownNotPassed(uint64 now_, uint64 withdrawAt);

    constructor(address admin, address treasury_, uint64 cooldown_) {
        if (admin == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (cooldown_ == 0) revert BadCooldown();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        treasury = treasury_;
        cooldown = cooldown_;
        emit TreasuryChanged(treasury_);
    }

    function setToken(address token, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (token == address(0)) revert ZeroAddress();
        supportedToken[token] = allowed;
        emit TokenSet(token, allowed);
    }

    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    function stake(address token, uint256 amount) external nonReentrant {
        if (!supportedToken[token]) revert TokenNotSupported(token);
        if (amount == 0) revert BadAmount();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 total = stakeOf[msg.sender][token] + amount;
        stakeOf[msg.sender][token] = total;
        emit Staked(msg.sender, token, amount, total);
    }

    /// @notice Запросить вывод. Залог остаётся доступным для слэшинга до вывода.
    function requestWithdraw(address token, uint256 amount) external {
        if (!supportedToken[token]) revert TokenNotSupported(token);
        if (amount == 0) revert BadAmount();
        uint256 pending = pendingWithdraw[msg.sender][token];
        if (pending != 0) revert PendingWithdrawExists(pending);
        if (stakeOf[msg.sender][token] < amount) revert BadAmount();
        uint64 at = uint64(block.timestamp) + cooldown;
        pendingWithdraw[msg.sender][token] = amount;
        withdrawAt[msg.sender][token] = at;
        emit WithdrawRequested(msg.sender, token, amount, at);
    }

    function withdraw(address token) external nonReentrant {
        uint256 requested = pendingWithdraw[msg.sender][token];
        if (requested == 0) revert NothingToWithdraw();
        uint64 at = withdrawAt[msg.sender][token];
        if (block.timestamp < at) revert CooldownNotPassed(uint64(block.timestamp), at);

        uint256 available = stakeOf[msg.sender][token];
        uint256 paid = requested > available ? available : requested;
        stakeOf[msg.sender][token] = available - paid;
        pendingWithdraw[msg.sender][token] = 0;
        withdrawAt[msg.sender][token] = 0;
        if (paid > 0) IERC20(token).safeTransfer(msg.sender, paid);
        emit Withdrawn(msg.sender, token, requested, paid);
    }

    /// @notice Списать залог агента в пользу пострадавшего. Возвращает фактически списанную сумму.
    /// Не переводит больше, чем есть; если залога нет — возвращает 0 без revert.
    function slash(
        address agent,
        address token,
        uint256 amount,
        address victim,
        bytes32 reason
    ) external onlyRole(SLASHER_ROLE) nonReentrant returns (uint256 slashed) {
        if (!supportedToken[token]) revert TokenNotSupported(token);
        if (agent == address(0)) revert ZeroAddress();
        if (victim == address(0)) victim = treasury;
        uint256 available = stakeOf[agent][token];
        slashed = amount > available ? available : amount;
        if (slashed == 0) return 0;
        stakeOf[agent][token] = available - slashed;
        IERC20(token).safeTransfer(victim, slashed);
        emit Slashed(agent, token, slashed, victim, reason);
    }
}
