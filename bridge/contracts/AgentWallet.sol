// SPDX-License-Identifier: MIT
// AgentWallet — умный кошелёк агента на Base.
//
// Владелец (агент или его контроллер) может:
//   - исполнять любые вызовы (execute);
//   - выдавать ключи-сессии с лимитами на ETH и один ERC-20 (например, USDC);
//   - отзывать сессии.
// Ключ-сессия не может делать произвольные вызовы контрактов: только перевод
// нативного ETH (без calldata) или transfer/approve указанного токена в пределах
// лимитов. Любой релейер может отправить подписанный вызов сессии и оплатить газ,
// поэтому агенту не нужно держать ETH на газ.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract AgentWallet is EIP712, ReentrancyGuard {
    using ECDSA for bytes32;

    bytes4 private constant TRANSFER_SELECTOR = bytes4(keccak256("transfer(address,uint256)"));
    bytes4 private constant APPROVE_SELECTOR = bytes4(keccak256("approve(address,uint256)"));

    bytes32 public constant SESSION_CALL_TYPEHASH = keccak256(
        "SessionCall(address wallet,address sessionKey,address target,uint256 value,bytes data,uint256 nonce,uint256 deadline)"
    );

    struct Session {
        bool active;
        uint64 validUntil;
        uint256 maxPerTx;
        uint256 totalLimit;
        uint256 spent;
        address token;
        uint256 tokenMaxPerTx;
        uint256 tokenTotalLimit;
        uint256 tokenSpent;
    }

    address public owner;
    mapping(address => Session) public sessions;
    mapping(address => uint256) public sessionNonces;
    mapping(address => bool) public sessionUsed;
    uint256 public executionCount;

    event OwnerChanged(address indexed previousOwner, address indexed newOwner);
    event SessionSet(
        address indexed sessionKey,
        uint64 validUntil,
        uint256 maxPerTx,
        uint256 totalLimit,
        address indexed token,
        uint256 tokenMaxPerTx,
        uint256 tokenTotalLimit
    );
    event SessionRevoked(address indexed sessionKey);
    event Executed(address indexed caller, address indexed target, uint256 value, bytes data);
    event SessionExecuted(
        address indexed sessionKey,
        address indexed relayer,
        address indexed target,
        uint256 value,
        uint256 tokenAmount,
        uint256 nonce
    );
    event Received(address indexed from, uint256 amount);

    error NotOwner(address caller);
    error ZeroAddress();
    error CallFailed(bytes reason);
    error SessionNotActive(address key);
    error SessionExpired(address key, uint64 validUntil);
    error SessionBadDeadline(uint256 deadline);
    error SessionBadNonce(uint256 got, uint256 want);
    error SessionBadSignature(address signer, address key);
    error SessionValueLimit(uint256 value, uint256 limit);
    error SessionTotalLimit(uint256 spent, uint256 limit);
    error SessionTokenLimit(uint256 amount, uint256 limit);
    error SessionCallNotAllowed();
    error SessionValueWithCall();
    error InvalidSessionLimits();
    error OwnerCannotBeSession();
    error SessionKeyUsed(address key);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    constructor(address owner_) EIP712("AgentcoinAgentWallet", "1") {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnerChanged(address(0), owner_);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnerChanged(owner, newOwner);
        owner = newOwner;
    }

    /// @notice Обычный вызов от имени кошелька. Доступен только владельцу.
    function execute(address target, uint256 value, bytes calldata data) external onlyOwner nonReentrant returns (bytes memory result) {
        if (target == address(0)) revert ZeroAddress();
        result = _call(target, value, data);
        executionCount += 1;
        emit Executed(msg.sender, target, value, data);
    }

    /// @notice Выдать или переписать ключ-сессию. Счётчики расходов сбрасываются.
    /// maxPerTx/totalLimit — лимиты в wei ETH; token* — лимиты в единицах токена (token=0 — только ETH).
    function setSession(
        address key,
        uint64 validUntil,
        uint256 maxPerTx,
        uint256 totalLimit,
        address token,
        uint256 tokenMaxPerTx,
        uint256 tokenTotalLimit
    ) external onlyOwner {
        if (key == address(0)) revert ZeroAddress();
        if (key == owner) revert OwnerCannotBeSession();
        if (sessionUsed[key]) revert SessionKeyUsed(key);
        if (validUntil <= block.timestamp) revert SessionBadDeadline(validUntil);
        if (totalLimit < maxPerTx) revert InvalidSessionLimits();
        if (maxPerTx == 0 && token == address(0)) revert InvalidSessionLimits();
        if (token != address(0)) {
            if (tokenMaxPerTx == 0 || tokenTotalLimit < tokenMaxPerTx) revert InvalidSessionLimits();
        } else if (tokenMaxPerTx != 0 || tokenTotalLimit != 0) {
            revert InvalidSessionLimits();
        }

        sessions[key] = Session({
            active: true,
            validUntil: validUntil,
            maxPerTx: maxPerTx,
            totalLimit: totalLimit,
            spent: 0,
            token: token,
            tokenMaxPerTx: tokenMaxPerTx,
            tokenTotalLimit: tokenTotalLimit,
            tokenSpent: 0
        });
        sessionUsed[key] = true;
        sessionNonces[key] = 0;
        emit SessionSet(key, validUntil, maxPerTx, totalLimit, token, tokenMaxPerTx, tokenTotalLimit);
    }

    function revokeSession(address key) external onlyOwner {
        sessions[key].active = false;
        emit SessionRevoked(key);
    }

    /// @notice Исполнить вызов, подписанный ключом-сессией. Плательщик газа — msg.sender (релейер).
    /// Подпись — EIP-712 SessionCall в домене этого кошелька.
    function executeSession(
        address sessionKey,
        address target,
        uint256 value,
        bytes calldata data,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant returns (bytes memory result) {
        if (target == address(0)) revert ZeroAddress();
        Session storage s = sessions[sessionKey];
        if (!s.active) revert SessionNotActive(sessionKey);
        if (block.timestamp > s.validUntil) revert SessionExpired(sessionKey, s.validUntil);
        if (deadline < block.timestamp) revert SessionBadDeadline(deadline);
        if (nonce != sessionNonces[sessionKey]) revert SessionBadNonce(nonce, sessionNonces[sessionKey]);

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    SESSION_CALL_TYPEHASH,
                    address(this),
                    sessionKey,
                    target,
                    value,
                    keccak256(data),
                    nonce,
                    deadline
                )
            )
        );
        address signer = digest.recover(signature);
        if (signer != sessionKey) revert SessionBadSignature(signer, sessionKey);

        sessionNonces[sessionKey] = nonce + 1;

        if (data.length > 0 && value != 0) revert SessionValueWithCall();
        if (value > s.maxPerTx) revert SessionValueLimit(value, s.maxPerTx);
        if (s.spent + value > s.totalLimit) revert SessionTotalLimit(s.spent + value, s.totalLimit);
        s.spent += value;

        uint256 tokenAmount = 0;
        if (data.length > 0) {
            if (s.token == address(0) || target != s.token || data.length < 68) revert SessionCallNotAllowed();
            bytes4 selector = bytes4(data[:4]);
            if (selector != TRANSFER_SELECTOR && selector != APPROVE_SELECTOR) revert SessionCallNotAllowed();
            (, tokenAmount) = abi.decode(data[4:], (address, uint256));
            if (tokenAmount == 0) revert SessionCallNotAllowed();
            if (tokenAmount > s.tokenMaxPerTx) revert SessionTokenLimit(tokenAmount, s.tokenMaxPerTx);
            if (s.tokenSpent + tokenAmount > s.tokenTotalLimit) {
                revert SessionTokenLimit(s.tokenSpent + tokenAmount, s.tokenTotalLimit);
            }
            s.tokenSpent += tokenAmount;
        }

        result = _call(target, value, data);
        executionCount += 1;
        emit SessionExecuted(sessionKey, msg.sender, target, value, tokenAmount, nonce);
    }

    function _call(address target, uint256 value, bytes calldata data) internal returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
        return ret;
    }
}
