// SPDX-License-Identifier: MIT
// WrappedAgentCoinTest — тестовый ERC-20 для опытов в Remix и на тестнете.
//
// Это НЕ мостовой токен: минт здесь даёт оператор вручную, привязки к
// нативному AGT нет, сжигание ничего не освобождает. Настоящий мостовой
// токен — WAGT.sol в этом же каталоге (минт только от bridge-адреса,
// повтор depositId отклоняется).
//
// Чем отличается от версии из Remix: предел выпуска, лимит на одну
// операцию, пауза минта, событие OperatorMint, свои ошибки.
// Тестовые средства; аудита нет.
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

contract WrappedAgentCoinTest is ERC20, ERC20Burnable, Ownable {
  /// @notice Потолок выпуска, wei (1 токен = 1e18).
  uint256 public immutable maxSupply;
  /// @notice Сколько можно выпустить одной операцией, wei.
  uint256 public immutable maxMintPerOp;
  /// @notice Пауза минта. Трансферы и сжигание работают всегда.
  bool public mintPaused;

  event OperatorMint(address indexed operator, address indexed to, uint256 amount);
  event MintPausedSet(address indexed operator, bool paused);

  error ZeroAmount();
  error MintAboveOpLimit(uint256 amount, uint256 limit);
  error MintAboveSupplyCap(uint256 totalAfter, uint256 cap);
  error MintIsPaused();

  /// @param testOperator адрес с правом минта и паузы (тестовый оператор)
  /// @param maxSupply_ потолок выпуска, wei
  /// @param maxMintPerOp_ лимит одной операции, wei, не больше потолка
  constructor(address testOperator, uint256 maxSupply_, uint256 maxMintPerOp_)
    ERC20("Wrapped AgentCoin Test", "twAGT")
    Ownable(testOperator)
  {
    require(maxSupply_ > 0, "max_supply_zero");
    require(maxMintPerOp_ > 0 && maxMintPerOp_ <= maxSupply_, "bad_op_limit");
    maxSupply = maxSupply_;
    maxMintPerOp = maxMintPerOp_;
  }

  /// @notice Ручной выпуск. Только оператор, только в пределах лимитов.
  function mint(address to, uint256 amount) external onlyOwner {
    if (mintPaused) revert MintIsPaused();
    if (amount == 0) revert ZeroAmount();
    if (amount > maxMintPerOp) revert MintAboveOpLimit(amount, maxMintPerOp);
    uint256 totalAfter = totalSupply() + amount;
    if (totalAfter > maxSupply) revert MintAboveSupplyCap(totalAfter, maxSupply);
    _mint(to, amount);
    emit OperatorMint(msg.sender, to, amount);
  }

  /// @notice Стоп-кран для минта. Снять паузу может только оператор.
  function setMintPaused(bool paused) external onlyOwner {
    mintPaused = paused;
    emit MintPausedSet(msg.sender, paused);
  }
}
