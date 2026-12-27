// SPDX-License-Identifier: MIT
// AgentEscrow — эскроу для сделок ИИ-агентов на Base (USDC, wAGT или ETH).
//
// Путь без спора:
//   1) покупатель создаёт сделку на уникальный invoiceId и вносит сумму;
//   2) покупатель подтверждает работу (release) — продавец получает оплату;
//      если покупатель молчит, продавец забирает оплату после deadline + disputeWindow (claim).
// Путь со спором:
//   3) любая сторона открывает спор до конца окна;
//   4) арбитр (роль ARBITER_ROLE, в проде — Safe/мультисиг) делит сумму между сторонами;
//      при доле продавца меньше 100% эскроу пытается списать залог продавца
//      в размере возмещения покупателю и записать спор в реестр репутации.
//
// Безопасные выплаты: эскроу сначала пробует отправить ETH/токен получателю.
// Если получатель-контракт не принимает ETH, а токен не переводит на адрес
// (например, чёрный список USDC), сумма не теряется и не блокирует release,
// claim или решение спора: она записывается в pendingPayout[token][получатель].
// Получатель сам забирает её через withdrawPayout(token, to) на любой свой адрес.
//
// Все записи о завершении/споре уходят в AgentReputationRegistry (если вызов не
// прошёл, оплата не блокируется). Комиссия протокола не взимается.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IAgentReputationRegistry.sol";
import "./interfaces/IAgentStake.sol";

contract AgentEscrow is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ARBITER_ROLE = keccak256("ARBITER_ROLE");

    uint8 public constant STATUS_NONE = 0;
    uint8 public constant STATUS_FUNDED = 1;
    uint8 public constant STATUS_DISPUTED = 2;
    uint8 public constant STATUS_RELEASED = 3;
    uint8 public constant STATUS_RESOLVED = 4;

    uint16 public constant BPS_DENOMINATOR = 10000;

    /// @dev Лимит газа на попытку выплаты при release/claim/споре. Если получатель
    /// тратит больше или откатывает вызов, сумма уходит в pendingPayout.
    uint256 public constant PUSH_GAS_LIMIT = 150000;

    struct Deal {
        address buyer;
        address seller;
        address token; // address(0) = нативный ETH Base
        uint256 amount;
        bytes32 invoiceId;
        uint64 deadline;
        uint64 createdAt;
        uint64 disputedAt;
        uint8 status;
        uint16 sellerShareBps;
    }

    uint64 public immutable disputeWindow;
    IAgentReputationRegistry public immutable reputation;
    IAgentStake public immutable stake;

    uint256 public dealCount;
    mapping(uint256 => Deal) private _deals;
    mapping(bytes32 => uint256) public dealByInvoice;

    /// @notice Недоставленные выплаты: pendingPayout[token][получатель]. token = address(0) — ETH.
    mapping(address => mapping(address => uint256)) public pendingPayout;

    event DealCreated(
        uint256 indexed dealId,
        address indexed buyer,
        address indexed seller,
        address token,
        uint256 amount,
        bytes32 invoiceId,
        uint64 deadline
    );
    event DealReleased(
        uint256 indexed dealId,
        address indexed seller,
        uint256 amount,
        bool claimedBySeller
    );
    event DisputeOpened(uint256 indexed dealId, address indexed opener, bytes32 reason);
    event DisputeResolved(
        uint256 indexed dealId,
        uint16 sellerShareBps,
        uint256 sellerAmount,
        uint256 buyerAmount
    );
    event SellerSlashed(
        uint256 indexed dealId,
        address indexed seller,
        address indexed token,
        uint256 requested,
        uint256 slashed,
        address victim
    );
    event ReputationCallFailed(uint256 indexed dealId, bool dispute);
    event PayoutQueued(
        uint256 indexed dealId,
        address indexed token,
        address indexed recipient,
        uint256 amount
    );
    event PayoutWithdrawn(
        address indexed token,
        address indexed recipient,
        address indexed to,
        uint256 amount
    );

    error ZeroAddress();
    error BadAmount();
    error BadDeadline();
    error BadInvoice();
    error InvoiceUsed(bytes32 invoiceId, uint256 dealId);
    error BadTokenAmount();
    error BadStatus(uint8 status);
    error OnlyBuyer();
    error OnlySeller();
    error OnlyParty();
    error BadWindow();
    error DisputeWindowClosed();
    error BadShare();
    error TransferFailed();
    error NothingToWithdraw();
    error UnknownDeal();

    constructor(
        address admin,
        address arbiter,
        address reputation_,
        address stake_,
        uint64 disputeWindow_
    ) {
        if (admin == address(0) || arbiter == address(0) || reputation_ == address(0) || stake_ == address(0)) {
            revert ZeroAddress();
        }
        if (disputeWindow_ == 0) revert BadWindow();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ARBITER_ROLE, arbiter);
        reputation = IAgentReputationRegistry(reputation_);
        stake = IAgentStake(stake_);
        disputeWindow = disputeWindow_;
    }

    /// @notice Внести оплату в эскроу. invoiceId должен быть уникальным (например, хеш счёта x402).
    function createDeal(
        address seller,
        address token,
        uint256 amount,
        uint64 deadline,
        bytes32 invoiceId
    ) external payable nonReentrant returns (uint256 id) {
        if (seller == address(0) || seller == msg.sender) revert ZeroAddress();
        if (amount == 0) revert BadAmount();
        if (deadline <= block.timestamp) revert BadDeadline();
        if (invoiceId == bytes32(0)) revert BadInvoice();
        uint256 used = dealByInvoice[invoiceId];
        if (used != 0) revert InvoiceUsed(invoiceId, used);

        if (token == address(0)) {
            if (msg.value != amount) revert BadAmount();
        } else {
            if (msg.value != 0) revert BadAmount();
            IERC20 erc20 = IERC20(token);
            uint256 beforeBalance = erc20.balanceOf(address(this));
            erc20.safeTransferFrom(msg.sender, address(this), amount);
            if (erc20.balanceOf(address(this)) - beforeBalance < amount) revert BadTokenAmount();
        }

        id = ++dealCount;
        _deals[id] = Deal({
            buyer: msg.sender,
            seller: seller,
            token: token,
            amount: amount,
            invoiceId: invoiceId,
            deadline: deadline,
            createdAt: uint64(block.timestamp),
            disputedAt: 0,
            status: STATUS_FUNDED,
            sellerShareBps: 0
        });
        dealByInvoice[invoiceId] = id;
        emit DealCreated(id, msg.sender, seller, token, amount, invoiceId, deadline);
    }

    /// @notice Покупатель подтверждает работу и выплачивает сумму продавцу.
    function release(uint256 dealId) external nonReentrant {
        Deal storage d = _deal(dealId);
        if (d.status != STATUS_FUNDED) revert BadStatus(d.status);
        if (msg.sender != d.buyer) revert OnlyBuyer();

        d.status = STATUS_RELEASED;
        uint256 amount = d.amount;
        _payout(dealId, d.token, d.seller, amount);
        emit DealReleased(dealId, d.seller, amount, false);
        _recordCompletion(dealId, d);
    }

    /// @notice Продавец забирает оплату после deadline + disputeWindow, если спора нет.
    function claim(uint256 dealId) external nonReentrant {
        Deal storage d = _deal(dealId);
        if (d.status != STATUS_FUNDED) revert BadStatus(d.status);
        if (msg.sender != d.seller) revert OnlySeller();
        if (block.timestamp < uint256(d.deadline) + uint256(disputeWindow)) revert DisputeWindowClosed();

        d.status = STATUS_RELEASED;
        uint256 amount = d.amount;
        _payout(dealId, d.token, d.seller, amount);
        emit DealReleased(dealId, d.seller, amount, true);
        _recordCompletion(dealId, d);
    }

    /// @notice Открыть спор до конца окна. Может любая сторона сделки.
    function openDispute(uint256 dealId, bytes32 reason) external {
        Deal storage d = _deal(dealId);
        if (d.status != STATUS_FUNDED) revert BadStatus(d.status);
        if (msg.sender != d.buyer && msg.sender != d.seller) revert OnlyParty();
        if (block.timestamp > uint256(d.deadline) + uint256(disputeWindow)) revert DisputeWindowClosed();

        d.status = STATUS_DISPUTED;
        d.disputedAt = uint64(block.timestamp);
        emit DisputeOpened(dealId, msg.sender, reason);
    }

    /// @notice Арбитр делит удерживаемую сумму. sellerShareBps — доля продавца в базисных пунктах (0..10000).
    /// Если доля продавца меньше 10000, разница возвращается покупателю, а залог продавца
    /// пытается списаться на ту же сумму (в пределах залога).
    function resolveDispute(uint256 dealId, uint16 sellerShareBps) external onlyRole(ARBITER_ROLE) nonReentrant {
        if (sellerShareBps > BPS_DENOMINATOR) revert BadShare();
        Deal storage d = _deal(dealId);
        if (d.status != STATUS_DISPUTED) revert BadStatus(d.status);

        d.status = STATUS_RESOLVED;
        d.sellerShareBps = sellerShareBps;

        uint256 sellerAmount = (d.amount * uint256(sellerShareBps)) / uint256(BPS_DENOMINATOR);
        uint256 buyerAmount = d.amount - sellerAmount;

        if (sellerAmount > 0) _payout(dealId, d.token, d.seller, sellerAmount);
        if (buyerAmount > 0) _payout(dealId, d.token, d.buyer, buyerAmount);

        emit DisputeResolved(dealId, sellerShareBps, sellerAmount, buyerAmount);
        _recordDispute(dealId, d, sellerShareBps == BPS_DENOMINATOR);

        if (buyerAmount > 0 && d.token != address(0)) {
            address token = d.token;
            address seller = d.seller;
            address buyer = d.buyer;
            bytes32 reason = keccak256(abi.encodePacked("ESCROW_DISPUTE", dealId));
            try stake.supportedToken(token) returns (bool supported) {
                if (supported) {
                    try stake.slash(seller, token, buyerAmount, buyer, reason) returns (uint256 slashed) {
                        emit SellerSlashed(dealId, seller, token, buyerAmount, slashed, buyer);
                    } catch {
                        emit SellerSlashed(dealId, seller, token, buyerAmount, 0, buyer);
                    }
                }
            } catch {
                // Контракт залога недоступен — оплата и спор уже завершены.
            }
        }
    }

    /// @notice Забрать недоставленную выплату (после failed push в release/claim/споре).
    /// Вызывает только сам получатель; забрать можно на свой другой адрес (to).
    function withdrawPayout(address token, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = pendingPayout[token][msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        pendingPayout[token][msg.sender] = 0;
        if (!_tryTransfer(token, to, amount, 0)) revert TransferFailed();
        emit PayoutWithdrawn(token, msg.sender, to, amount);
    }

    function getDeal(uint256 dealId) external view returns (Deal memory) {
        return _deal(dealId);
    }

    function _deal(uint256 dealId) internal view returns (Deal storage d) {
        d = _deals[dealId];
        if (d.buyer == address(0)) revert UnknownDeal();
    }

    /// @dev Пытается отправить сумму получателю. При неудаче сумма остаётся в контракте
    /// и записывается в pendingPayout, чтобы не блокировать завершение сделки.
    function _payout(uint256 dealId, address token, address to, uint256 amount) internal {
        if (_tryTransfer(token, to, amount, PUSH_GAS_LIMIT)) return;
        pendingPayout[token][to] += amount;
        emit PayoutQueued(dealId, token, to, amount);
    }

    /// @dev Безопасный перевод без revert: ETH — call с лимитом газа, ERC-20 — call
    /// с проверкой success и bool-ответа (пустой ответ считается успехом). gasLimit = 0 — без лимита.
    function _tryTransfer(address token, address to, uint256 amount, uint256 gasLimit) internal returns (bool ok) {
        if (token == address(0)) {
            if (gasLimit == 0) {
                (ok, ) = payable(to).call{value: amount}("");
            } else {
                (ok, ) = payable(to).call{value: amount, gas: gasLimit}("");
            }
            return ok;
        }
        bytes memory data = abi.encodeWithSelector(IERC20.transfer.selector, to, amount);
        bytes memory ret;
        if (gasLimit == 0) {
            (ok, ret) = token.call(data);
        } else {
            (ok, ret) = token.call{gas: gasLimit}(data);
        }
        if (!ok) return false;
        if (ret.length == 0) return true;
        if (ret.length < 32) return false;
        uint256 word;
        assembly {
            word := mload(add(ret, 32))
        }
        return word != 0;
    }

    function _recordCompletion(uint256 dealId, Deal storage d) internal {
        try reputation.recordCompletion(dealId, d.buyer, d.seller, d.token, d.amount) {} catch {
            emit ReputationCallFailed(dealId, false);
        }
    }

    function _recordDispute(uint256 dealId, Deal storage d, bool sellerWon) internal {
        try reputation.recordDispute(dealId, d.buyer, d.seller, d.token, d.amount, sellerWon) {} catch {
            emit ReputationCallFailed(dealId, true);
        }
    }
}
