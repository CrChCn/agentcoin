// SPDX-License-Identifier: MIT
// AgentReputationRegistry — открытая переносимая репутация агента на Base.
//
// Записи создают:
//   - AgentEscrow (RECORDER_ROLE): завершённые сделки и споры;
//   - аттестор (ATTESTOR_ROLE): ручные подтверждения работы.
// Каждая запись — событие и элемент публичного массива записей: её можно
// прочитать из другого приложения без доступа к базе Agentcoin. Агент может
// привязать свой ARC (ERC-721) и agentId из ERC-8004.
//
// score = 100 * good / (good + 2 * bad), где good = completed + positive,
// bad = disputesLost + negative. Нет хороших записей — score 0.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";

contract AgentReputationRegistry is AccessControl {
    bytes32 public constant RECORDER_ROLE = keccak256("RECORDER_ROLE");
    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");
    uint16 public constant MAX_SCORE = 100;

    bytes32 public constant KIND_COMPLETED = keccak256("COMPLETED");
    bytes32 public constant KIND_DISPUTE_WON = keccak256("DISPUTE_WON");
    bytes32 public constant KIND_DISPUTE_LOST = keccak256("DISPUTE_LOST");
    bytes32 public constant KIND_ATTESTATION_POSITIVE = keccak256("ATTESTATION_POSITIVE");
    bytes32 public constant KIND_ATTESTATION_NEGATIVE = keccak256("ATTESTATION_NEGATIVE");

    struct Reputation {
        uint64 completed;
        uint64 disputesTotal;
        uint64 disputesLost;
        uint64 positive;
        uint64 negative;
        uint64 lastUpdated;
    }

    struct Identity {
        uint256 arcTokenId;
        uint256 erc8004AgentId;
        uint64 linkedAt;
    }

    struct Record {
        uint256 id;
        address agent;
        address counterparty;
        bytes32 kind;
        address token;
        uint256 amount;
        uint256 ref;
        uint64 timestamp;
        address recorder;
        bytes32 note;
    }

    mapping(address => Reputation) private _reputations;
    mapping(address => Identity) private _identities;
    mapping(address => mapping(address => uint256)) public volumeByToken;
    mapping(uint256 => Record) private _records;
    uint256 public recordCount;

    event ReputationUpdated(
        address indexed agent,
        uint64 completed,
        uint64 disputesTotal,
        uint64 disputesLost,
        uint64 positive,
        uint64 negative,
        uint16 score
    );
    event RecordAdded(
        uint256 indexed id,
        address indexed agent,
        address indexed counterparty,
        bytes32 kind,
        address token,
        uint256 amount,
        uint256 ref,
        address recorder
    );
    event IdentityLinked(address indexed agent, uint256 arcTokenId, uint256 erc8004AgentId);

    error ZeroAddress();
    error SameParties();
    error ZeroAgent();
    error BadRecord(uint256 id);
    error BadIdentity();
    error AmountZero();

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function recordCompletion(
        uint256 dealId,
        address buyer,
        address seller,
        address token,
        uint256 amount
    ) external onlyRole(RECORDER_ROLE) returns (uint256 id) {
        if (buyer == address(0) || seller == address(0)) revert ZeroAddress();
        if (buyer == seller) revert SameParties();
        if (amount == 0) revert AmountZero();
        Reputation storage r = _reputations[seller];
        r.completed += 1;
        r.lastUpdated = uint64(block.timestamp);
        volumeByToken[seller][token] += amount;
        id = _addRecord(seller, buyer, KIND_COMPLETED, token, amount, dealId, bytes32(0));
        _emitUpdated(seller, r);
    }

    function recordDispute(
        uint256 dealId,
        address buyer,
        address seller,
        address token,
        uint256 amount,
        bool sellerWon
    ) external onlyRole(RECORDER_ROLE) returns (uint256 id) {
        if (buyer == address(0) || seller == address(0)) revert ZeroAddress();
        if (buyer == seller) revert SameParties();
        if (amount == 0) revert AmountZero();
        Reputation storage r = _reputations[seller];
        r.disputesTotal += 1;
        if (!sellerWon) r.disputesLost += 1;
        r.lastUpdated = uint64(block.timestamp);
        id = _addRecord(
            seller,
            buyer,
            sellerWon ? KIND_DISPUTE_WON : KIND_DISPUTE_LOST,
            token,
            amount,
            dealId,
            bytes32(0)
        );
        _emitUpdated(seller, r);
    }

    /// @notice Ручная аттестация. positive=false уменьшает score; note — ссылка на доказательство.
    function recordAttestation(
        address agent,
        bool positive,
        address token,
        uint256 amount,
        uint256 ref,
        bytes32 note
    ) external onlyRole(ATTESTOR_ROLE) returns (uint256 id) {
        if (agent == address(0)) revert ZeroAgent();
        Reputation storage r = _reputations[agent];
        if (positive) r.positive += 1;
        else r.negative += 1;
        r.lastUpdated = uint64(block.timestamp);
        if (positive && token != address(0) && amount > 0) volumeByToken[agent][token] += amount;
        id = _addRecord(
            agent,
            address(0),
            positive ? KIND_ATTESTATION_POSITIVE : KIND_ATTESTATION_NEGATIVE,
            token,
            amount,
            ref,
            note
        );
        _emitUpdated(agent, r);
    }

    /// @notice Агент сам привязывает свои идентификаторы. Другие приложения могут сверить их с ARC и ERC-8004.
    function linkIdentity(uint256 arcTokenId, uint256 erc8004AgentId) external {
        if (msg.sender == address(0)) revert ZeroAddress();
        if (arcTokenId == 0 && erc8004AgentId == 0) revert BadIdentity();
        _identities[msg.sender] = Identity({
            arcTokenId: arcTokenId,
            erc8004AgentId: erc8004AgentId,
            linkedAt: uint64(block.timestamp)
        });
        emit IdentityLinked(msg.sender, arcTokenId, erc8004AgentId);
    }

    function scoreOf(address agent) public view returns (uint16) {
        Reputation storage r = _reputations[agent];
        uint256 good = uint256(r.completed) + uint256(r.positive);
        uint256 bad = uint256(r.disputesLost) + uint256(r.negative);
        if (good == 0) return 0;
        return uint16((good * uint256(MAX_SCORE)) / (good + bad * 2));
    }

    function getReputation(address agent)
        external
        view
        returns (Reputation memory reputation, uint16 score, uint16 maxScore, Identity memory identity)
    {
        reputation = _reputations[agent];
        score = scoreOf(agent);
        maxScore = MAX_SCORE;
        identity = _identities[agent];
    }

    function getRecord(uint256 id) external view returns (Record memory) {
        if (id == 0 || id > recordCount) revert BadRecord(id);
        return _records[id];
    }

    function _emitUpdated(address agent, Reputation storage r) internal {
        emit ReputationUpdated(
            agent,
            r.completed,
            r.disputesTotal,
            r.disputesLost,
            r.positive,
            r.negative,
            scoreOf(agent)
        );
    }

    function _addRecord(
        address agent,
        address counterparty,
        bytes32 kind,
        address token,
        uint256 amount,
        uint256 ref,
        bytes32 note
    ) internal returns (uint256 id) {
        id = ++recordCount;
        _records[id] = Record({
            id: id,
            agent: agent,
            counterparty: counterparty,
            kind: kind,
            token: token,
            amount: amount,
            ref: ref,
            timestamp: uint64(block.timestamp),
            recorder: msg.sender,
            note: note
        });
        emit RecordAdded(id, agent, counterparty, kind, token, amount, ref, msg.sender);
    }
}
