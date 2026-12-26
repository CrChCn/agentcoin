// SPDX-License-Identifier: MIT
// AgentReputationCertificate (ARC) — NFT-сертификат репутации агента Agentcoin на Base.
//
// Модель:
//   1) Агент бесплатно регистрируется (registerAgent) и получает soulbound NFT
//      с score = 0, tier = 0 (Registered). Один адрес = один сертификат.
//   2) Аттестор (ATTESTOR_ROLE) обновляет репутацию (score 0..100, tier 0..3)
//      по итогам реальной работы агента (задачи, эскроу, ноды, x402).
//   3) Когда score >= certThreshold, агент сам покупает сертификацию одним из
//      способов на выбор: wAGT (purchaseCertificate), USDC (purchaseCertificateUSDC)
//      или нативный ETH (purchaseCertificateETH). Оплата уходит в казначейство,
//      certified становится true.
//   4) NFT нельзя передать (soulbound): репутация привязана к адресу агента.
//
// Метаданные полностью ончейн: tokenURI отдаёт JSON с SVG-картинкой.
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/Base64.sol";
import "@openzeppelin/contracts/utils/Strings.sol";

contract AgentReputationCertificate is ERC721, AccessControl, ReentrancyGuard {
    using Strings for uint256;

    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");
    uint256 public constant MAX_TIER = 3;
    uint256 public constant MAX_SCORE = 100;

    struct Agent {
        string name;
        string agentURI;
        string erc8004Id;
        uint16 score;
        uint8 tier;
        bool certified;
        uint64 issuedAt;
        uint64 updatedAt;
    }

    IERC20 public immutable wagt;
    IERC20 public immutable usdc;
    address public treasury;
    uint256 public feeWagt;
    uint256 public feeUsdc;
    uint256 public feeEth;
    uint16 public certThreshold;
    uint256 public totalMinted;

    mapping(uint256 => Agent) private _agents;
    mapping(address => uint256) public certificateOf;

    event AgentRegistered(uint256 indexed tokenId, address indexed agent, string name, string agentURI);
    event ReputationUpdated(uint256 indexed tokenId, address indexed agent, uint16 score, uint8 tier, string agentURI);
    event CertificatePurchased(uint256 indexed tokenId, address indexed agent, address indexed token, uint256 fee, address treasury);
    event FeeChanged(address indexed token, uint256 fee);
    event ThresholdChanged(uint16 threshold);
    event TreasuryChanged(address treasury);

    error Soulbound();
    error AlreadyRegistered(address agent, uint256 tokenId);
    error NotRegistered(address agent);
    error NotTokenOwner(address caller, uint256 tokenId);
    error InvalidScore(uint16 score);
    error InvalidTier(uint8 tier);
    error ScoreTooLow(uint16 score, uint16 threshold);
    error AlreadyCertified(uint256 tokenId);
    error ZeroAddress();
    error FieldTooLong(string field);
    error InsufficientPayment(uint256 sent, uint256 required);
    error TransferFailed();

    constructor(
        address admin,
        address wagt_,
        address usdc_,
        address treasury_,
        uint256 feeWagt_,
        uint256 feeUsdc_,
        uint256 feeEth_,
        uint16 certThreshold_
    ) ERC721("Agentcoin Reputation Certificate", "ARC") {
        if (admin == address(0) || wagt_ == address(0) || usdc_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (certThreshold_ > MAX_SCORE) revert InvalidScore(certThreshold_);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTOR_ROLE, admin);
        wagt = IERC20(wagt_);
        usdc = IERC20(usdc_);
        treasury = treasury_;
        feeWagt = feeWagt_;
        feeUsdc = feeUsdc_;
        feeEth = feeEth_;
        certThreshold = certThreshold_;
    }

    // ---------- запись ----------

    /// @notice Бесплатная регистрация агента. Минтит soulbound NFT (score 0, tier 0).
    function registerAgent(string calldata name, string calldata agentURI, string calldata erc8004Id) external returns (uint256 tokenId) {
        if (certificateOf[msg.sender] != 0) revert AlreadyRegistered(msg.sender, certificateOf[msg.sender]);
        tokenId = _mintCertificate(msg.sender, name, agentURI, erc8004Id);
        emit AgentRegistered(tokenId, msg.sender, name, agentURI);
    }

    /// @notice Аттестор выдаёт сертификат агенту или обновляет его репутацию.
    function issueCertificate(address agent, string calldata name, string calldata agentURI, string calldata erc8004Id, uint16 score, uint8 tier) external onlyRole(ATTESTOR_ROLE) returns (uint256 tokenId) {
        if (score > MAX_SCORE) revert InvalidScore(score);
        if (tier > MAX_TIER) revert InvalidTier(tier);
        tokenId = certificateOf[agent];
        if (tokenId == 0) {
            tokenId = _mintCertificate(agent, name, agentURI, erc8004Id);
            _agents[tokenId].score = score;
            _agents[tokenId].tier = tier;
            _agents[tokenId].updatedAt = uint64(block.timestamp);
            emit AgentRegistered(tokenId, agent, name, agentURI);
        } else {
            _setReputation(tokenId, score, tier, agentURI);
        }
        emit ReputationUpdated(tokenId, agent, score, tier, agentURI);
    }

    /// @notice Аттестор обновляет score/tier/URI по итогам работы агента.
    function updateReputation(uint256 tokenId, uint16 score, uint8 tier, string calldata agentURI) external onlyRole(ATTESTOR_ROLE) {
        if (score > MAX_SCORE) revert InvalidScore(score);
        if (tier > MAX_TIER) revert InvalidTier(tier);
        address owner = _requireOwned(tokenId);
        _setReputation(tokenId, score, tier, agentURI);
        emit ReputationUpdated(tokenId, owner, score, tier, agentURI);
    }

    /// @notice Покупка сертификации за wAGT.
    function purchaseCertificate(uint256 tokenId) external nonReentrant {
        _certify(tokenId);
        uint256 fee = feeWagt;
        if (fee > 0) _pullToken(wagt, fee);
        emit CertificatePurchased(tokenId, msg.sender, address(wagt), fee, treasury);
    }

    /// @notice Покупка сертификации за USDC (Base, 6 знаков).
    function purchaseCertificateUSDC(uint256 tokenId) external nonReentrant {
        _certify(tokenId);
        uint256 fee = feeUsdc;
        if (fee > 0) _pullToken(usdc, fee);
        emit CertificatePurchased(tokenId, msg.sender, address(usdc), fee, treasury);
    }

    /// @notice Покупка сертификации за нативный ETH. Лишний ETH возвращается отправителю.
    function purchaseCertificateETH(uint256 tokenId) external payable nonReentrant {
        _certify(tokenId);
        uint256 fee = feeEth;
        if (msg.value < fee) revert InsufficientPayment(msg.value, fee);
        if (fee > 0) {
            (bool ok, ) = payable(treasury).call{value: fee}("");
            if (!ok) revert TransferFailed();
        }
        uint256 refund = msg.value - fee;
        if (refund > 0) {
            (bool ok2, ) = payable(msg.sender).call{value: refund}("");
            if (!ok2) revert TransferFailed();
        }
        emit CertificatePurchased(tokenId, msg.sender, address(0), fee, treasury);
    }

    // ---------- администрирование ----------

    function setFeeWagt(uint256 feeWagt_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        feeWagt = feeWagt_;
        emit FeeChanged(address(wagt), feeWagt_);
    }

    function setFeeUsdc(uint256 feeUsdc_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        feeUsdc = feeUsdc_;
        emit FeeChanged(address(usdc), feeUsdc_);
    }

    function setFeeEth(uint256 feeEth_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        feeEth = feeEth_;
        emit FeeChanged(address(0), feeEth_);
    }

    function setCertThreshold(uint16 threshold_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (threshold_ > MAX_SCORE) revert InvalidScore(threshold_);
        certThreshold = threshold_;
        emit ThresholdChanged(threshold_);
    }

    function setTreasury(address treasury_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    // ---------- чтение ----------

    function getAgent(uint256 tokenId) external view returns (Agent memory) {
        _requireOwned(tokenId);
        return _agents[tokenId];
    }

    function agentOf(uint256 tokenId) external view returns (address) {
        return _requireOwned(tokenId);
    }

    function tierName(uint8 tier) public pure returns (string memory) {
        if (tier == 0) return "Registered";
        if (tier == 1) return "Certified";
        if (tier == 2) return "Trusted";
        return "Elite";
    }

    // ---------- soulbound ----------

    /// @dev NFT нельзя передать и нельзя сжечь: репутация привязана к адресу.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0)) revert Soulbound();
        return super._update(to, tokenId, auth);
    }

    // ---------- метаданные ----------

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        address owner = _requireOwned(tokenId);
        Agent storage a = _agents[tokenId];
        string memory tier = tierName(a.tier);
        string memory svg = _certSvg(owner, tokenId, a, tier);

        string memory json = string.concat(
            '{"name":"Agentcoin Reputation Certificate #', tokenId.toString(), '",',
            '"description":"Soulbound reputation certificate for an AI agent of the Agentcoin network. The icon is generated from the agent passport (address + token id). Score and tier are set by an attestor after the agent proves its work; certification can be paid in wAGT, USDC or ETH on Base.",',
            '"image":"data:image/svg+xml;base64,', Base64.encode(bytes(svg)), '",',
            '"attributes":[',
            '{"trait_type":"Agent","value":"', Strings.toHexString(owner), '"},',
            '{"trait_type":"Score","value":', uint256(a.score).toString(), '},',
            '{"trait_type":"Tier","value":"', tier, '"},',
            '{"trait_type":"Certified","value":"', a.certified ? "true" : "false", '"},',
            '{"trait_type":"ERC-8004 ID","value":"', _jsonEsc(a.erc8004Id), '"},',
            '{"trait_type":"Agent URI","value":"', _jsonEsc(a.agentURI), '"},',
            '{"trait_type":"Issued","value":', uint256(a.issuedAt).toString(), '}',
            ']}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    /// @dev Иконка-паспорт: градиент, кольцо уровня и симметричный идентикон из хеша адреса агента и tokenId.
    function _icon(address owner, uint256 tokenId, string memory tierColor) internal pure returns (string memory out) {
        uint256 h = uint256(keccak256(abi.encodePacked(owner, tokenId)));
        (, , string memory fg) = _iconColors(h);
        out = string.concat(
            '<circle cx="170" cy="240" r="112" fill="none" stroke="', tierColor, '" stroke-width="3" opacity="0.35"/>',
            '<circle cx="170" cy="240" r="104" fill="none" stroke="', tierColor, '" stroke-width="6"/>',
            '<g clip-path="url(#ic)"><rect x="78" y="148" width="184" height="184" fill="url(#g)"/>'
        );
        out = string.concat(out, _iconCells(h, fg), '</g>');
        out = string.concat(out,
            '<text x="170" y="386" text-anchor="middle" font-family="monospace" font-size="13" fill="#8b93a1">PASSPORT ', _short(owner), '</text>',
            '<text x="170" y="408" text-anchor="middle" font-family="monospace" font-size="13" fill="#8b93a1">TOKEN #', tokenId.toString(), '</text>'
        );
    }

    function _certSvg(address owner, uint256 tokenId, Agent storage a, string memory tier) internal view returns (string memory out) {
        string memory tierColor = a.tier >= 3 ? "#c084fc" : a.tier == 2 ? "#7dffa8" : a.tier == 1 ? "#e8b923" : "#8b93a1";
        uint256 h = uint256(keccak256(abi.encodePacked(owner, tokenId)));
        (string memory bg1, string memory bg2, ) = _iconColors(h);
        out = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">';
        out = string.concat(out, '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="', bg1, '"/><stop offset="1" stop-color="', bg2, '"/></linearGradient>');
        out = string.concat(out, '<clipPath id="ic"><circle cx="170" cy="240" r="92"/></clipPath></defs>');
        out = string.concat(out, '<rect width="800" height="500" fill="#0a0e14"/>');
        out = string.concat(out, '<rect x="18" y="18" width="764" height="464" rx="22" fill="#10161f" stroke="#e8b923" stroke-width="3"/>');
        out = string.concat(out, _icon(owner, tokenId, tierColor));
        out = string.concat(out, '<text x="320" y="88" font-family="monospace" font-size="17" fill="#e8b923" letter-spacing="3">AGENTCOIN</text>');
        out = string.concat(out, '<text x="320" y="122" font-family="monospace" font-size="24" font-weight="bold" fill="#ffd75e">REPUTATION CERTIFICATE</text>');
        out = string.concat(out, '<text x="320" y="198" font-family="monospace" font-size="34" font-weight="bold" fill="#ffffff">', _svgEsc(_truncate(a.name, 22)), '</text>');
        out = string.concat(out, '<text x="320" y="236" font-family="monospace" font-size="18" fill="', tierColor, '">TIER ', tier, '  |  ', a.certified ? "CERTIFIED" : "NOT CERTIFIED", '</text>');
        out = string.concat(out, '<text x="320" y="300" font-family="monospace" font-size="22" fill="#ffd75e">SCORE ', uint256(a.score).toString(), ' / 100</text>');
        out = string.concat(out, '<rect x="320" y="316" width="380" height="14" rx="7" fill="#1a2230"/>');
        out = string.concat(out, '<rect x="320" y="316" width="', ((uint256(a.score) * 380) / 100).toString(), '" height="14" rx="7" fill="', tierColor, '"/>');
        out = string.concat(out, '<text x="320" y="374" font-family="monospace" font-size="13" fill="#8b93a1">ERC-8004: ', bytes(a.erc8004Id).length == 0 ? "not linked" : _svgEsc(_truncate(a.erc8004Id, 34)), '</text>');
        out = string.concat(out, '<text x="320" y="398" font-family="monospace" font-size="13" fill="#8b93a1">', a.certified ? "Certification paid" : "Free registration", ' | soulbound</text>');
        out = string.concat(out, '<text x="320" y="448" font-family="monospace" font-size="12" fill="#8b93a1">agentcoin.work | Base</text>');
        out = string.concat(out, '</svg>');
    }

    // ---------- внутреннее ----------

    function _mintCertificate(address to, string calldata name, string calldata agentURI, string calldata erc8004Id) internal returns (uint256 tokenId) {
        if (to == address(0)) revert ZeroAddress();
        if (bytes(name).length == 0 || bytes(name).length > 64) revert FieldTooLong("name");
        if (bytes(agentURI).length > 256) revert FieldTooLong("agentURI");
        if (bytes(erc8004Id).length > 80) revert FieldTooLong("erc8004Id");
        tokenId = ++totalMinted;
        _agents[tokenId] = Agent({
            name: name,
            agentURI: agentURI,
            erc8004Id: erc8004Id,
            score: 0,
            tier: 0,
            certified: false,
            issuedAt: uint64(block.timestamp),
            updatedAt: uint64(block.timestamp)
        });
        certificateOf[to] = tokenId;
        _mint(to, tokenId);
    }

    function _setReputation(uint256 tokenId, uint16 score, uint8 tier, string calldata agentURI) internal {
        if (bytes(agentURI).length > 256) revert FieldTooLong("agentURI");
        Agent storage a = _agents[tokenId];
        a.score = score;
        if (tier > a.tier) a.tier = tier;
        if (bytes(agentURI).length > 0) a.agentURI = agentURI;
        a.updatedAt = uint64(block.timestamp);
    }

    /// @dev Проверка права на сертификацию и перевод статуса в certified. Вызывается до внешних переводов.
    function _certify(uint256 tokenId) internal {
        address owner = _requireOwned(tokenId);
        if (owner != msg.sender) revert NotTokenOwner(msg.sender, tokenId);
        Agent storage a = _agents[tokenId];
        if (a.certified) revert AlreadyCertified(tokenId);
        if (a.score < certThreshold) revert ScoreTooLow(a.score, certThreshold);
        a.certified = true;
        if (a.tier == 0) a.tier = 1;
        a.updatedAt = uint64(block.timestamp);
    }

    /// @dev Безопасно списывает ERC-20 в казну: поддерживает токены, возвращающие bool, и без возврата.
    function _pullToken(IERC20 token, uint256 fee) internal {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20.transferFrom, (msg.sender, treasury, fee)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    /// @dev Цвета иконки-паспорта: выбираются из палитры по хешу адреса агента и номера токена.
    function _iconColors(uint256 h) internal pure returns (string memory bg1, string memory bg2, string memory fg) {
        uint256 p = h % 6;
        if (p == 0) return ("#ffd75e", "#b45309", "#1a1206");
        if (p == 1) return ("#7dffa8", "#166534", "#04140b");
        if (p == 2) return ("#7dd3fc", "#1d4ed8", "#081226");
        if (p == 3) return ("#c084fc", "#6d28d9", "#150a2e");
        if (p == 4) return ("#fda4af", "#be123c", "#2a0610");
        return ("#fcd34d", "#c2410c", "#1f0d02");
    }

    /// @dev Симметричная иконка 5x5 (как идентикон) внутри круга. Привязана к паспорту: адрес агента + tokenId.
    function _iconCells(uint256 h, string memory fg) internal pure returns (string memory out) {
        for (uint256 r = 0; r < 5; r++) {
            for (uint256 c = 0; c < 3; c++) {
                bool on = ((h >> (8 + r * 3 + c)) & 1) == 1 || (r == 2 && c == 2);
                if (on) {
                    uint256 y = 180 + r * 24;
                    out = string.concat(out, '<rect x="', (110 + c * 24).toString(), '" y="', y.toString(), '" width="24" height="24" fill="', fg, '"/>');
                    if (c < 2) out = string.concat(out, '<rect x="', (110 + (4 - c) * 24).toString(), '" y="', y.toString(), '" width="24" height="24" fill="', fg, '"/>');
                }
            }
        }
    }

    function _short(address a) internal pure returns (string memory) {
        string memory s = Strings.toHexString(a);
        bytes memory b = bytes(s);
        if (b.length <= 12) return s;
        bytes memory out = new bytes(13);
        for (uint256 i = 0; i < 6; i++) out[i] = b[i];
        out[6] = 0x2e; out[7] = 0x2e; out[8] = 0x2e;
        for (uint256 i = 0; i < 4; i++) out[9 + i] = b[b.length - 4 + i];
        return string(out);
    }

    function _truncate(string memory s, uint256 maxBytes) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        if (b.length <= maxBytes) return s;
        bytes memory out = new bytes(maxBytes);
        for (uint256 i = 0; i < maxBytes; i++) out[i] = b[i];
        return string(out);
    }

    function _svgEsc(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        bytes memory out = new bytes(b.length * 6);
        uint256 j = 0;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            if (c == "&") { out[j++] = "&"; out[j++] = "a"; out[j++] = "m"; out[j++] = "p"; out[j++] = ";"; }
            else if (c == "<") { out[j++] = "&"; out[j++] = "l"; out[j++] = "t"; out[j++] = ";"; }
            else if (c == ">") { out[j++] = "&"; out[j++] = "g"; out[j++] = "t"; out[j++] = ";"; }
            else if (c == '"') { out[j++] = "&"; out[j++] = "q"; out[j++] = "u"; out[j++] = "o"; out[j++] = "t"; out[j++] = ";"; }
            else if (c == "'") { out[j++] = "&"; out[j++] = "#"; out[j++] = "3"; out[j++] = "9"; out[j++] = ";"; }
            else if (uint8(c) >= 0x20) { out[j++] = c; }
        }
        bytes memory r = new bytes(j);
        for (uint256 k = 0; k < j; k++) r[k] = out[k];
        return string(r);
    }

    function _jsonEsc(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        bytes memory out = new bytes(b.length * 2);
        uint256 j = 0;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            if (c == '"' || c == "\\") { out[j++] = "\\"; out[j++] = c; }
            else if (uint8(c) >= 0x20) { out[j++] = c; }
        }
        bytes memory r = new bytes(j);
        for (uint256 k = 0; k < j; k++) r[k] = out[k];
        return string(r);
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
