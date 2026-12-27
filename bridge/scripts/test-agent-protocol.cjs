// Локальная проверка слоя доверия агентов на встроенной сети Hardhat:
// AgentWallet + AgentWalletFactory, AgentStake, AgentReputationRegistry, AgentEscrow.
// Запуск:
//   cd bridge
//   node node_modules/hardhat/internal/cli/cli.js run --network hardhat scripts/test-agent-protocol.cjs
const hre = require('hardhat');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function expectRevert(promise, text) {
  try {
    await promise;
  } catch (e) {
    const msg = String(e.shortMessage || e.message || e);
    assert(msg.includes(text), `ожидал "${text}", получил: ${msg}`);
    return;
  }
  assert.fail(`ожидал revert "${text}", но вызов прошёл`);
}

async function main() {
  const { ethers } = hre;
  const trust = await import(pathToFileURL(path.join(__dirname, '..', 'sdk', 'agent-trust.mjs')).href);
  assert.equal(trust.invoiceId('check'), ethers.id('check'));
  assert.equal(trust.usdcAmount('1.5'), 1_500_000n);
  await expectRevert(Promise.resolve().then(() => trust.usdcAmount('1.1234567')), 'USDC');
  const signers = await ethers.getSigners();
  const [admin, arbiter, buyer, seller, buyer2, seller2, attestor, relayer, sessionKey, other, treasury] = signers;
  const recipient = signers[11];
  const staker = signers[12];
  const ethSeller = signers[13];
  const ethBuyer = signers[14];

  const now = async () => Number((await ethers.provider.getBlock('latest')).timestamp);
  const advance = async (seconds) => {
    await ethers.provider.send('evm_increaseTime', [seconds]);
    await ethers.provider.send('evm_mine', []);
  };

  // ---------- токены-заглушки ----------
  // Оба токена используют WrappedAGT (18 знаков) как заглушку. В проде USDC — 6 знаков,
  // лимиты в контракте задаются в сырых единицах токена.
  const Token = await ethers.getContractFactory('WrappedAGT');
  const wagt = await Token.deploy(admin.address);
  await wagt.waitForDeployment();
  const usdc = await Token.deploy(admin.address);
  await usdc.waitForDeployment();
  await (await wagt.grantRole(await wagt.GATEWAY_ROLE(), admin.address)).wait();
  await (await usdc.grantRole(await usdc.GATEWAY_ROLE(), admin.address)).wait();
  const wagtAddr = await wagt.getAddress();
  const usdcAddr = await usdc.getAddress();

  // ---------- развёртывание слоя ----------
  const Registry = await ethers.getContractFactory('AgentReputationRegistry');
  const registry = await Registry.deploy(admin.address);
  await registry.waitForDeployment();
  const Stake = await ethers.getContractFactory('AgentStake');
  const stake = await Stake.deploy(admin.address, treasury.address, 3 * 24 * 3600);
  await stake.waitForDeployment();
  const Escrow = await ethers.getContractFactory('AgentEscrow');
  const escrow = await Escrow.deploy(
    admin.address,
    arbiter.address,
    await registry.getAddress(),
    await stake.getAddress(),
    3 * 24 * 3600
  );
  await escrow.waitForDeployment();
  const Factory = await ethers.getContractFactory('AgentWalletFactory');
  const factory = await Factory.deploy();
  await factory.waitForDeployment();

  const registryAddr = await registry.getAddress();
  const stakeAddr = await stake.getAddress();
  const escrowAddr = await escrow.getAddress();

  await (await registry.grantRole(await registry.RECORDER_ROLE(), escrowAddr)).wait();
  await (await registry.grantRole(await registry.ATTESTOR_ROLE(), attestor.address)).wait();
  await (await stake.grantRole(await stake.SLASHER_ROLE(), escrowAddr)).wait();
  await (await stake.grantRole(await stake.SLASHER_ROLE(), admin.address)).wait(); // только для прямого теста slash
  await (await stake.setToken(wagtAddr, true)).wait();
  await (await stake.setToken(usdcAddr, true)).wait();

  // размеры контрактов
  const Wallet = await ethers.getContractFactory('AgentWallet');
  const walletProbe = await Wallet.deploy(admin.address);
  await walletProbe.waitForDeployment();
  for (const [name, contract] of [
    ['AgentWallet', walletProbe],
    ['AgentWalletFactory', factory],
    ['AgentStake', stake],
    ['AgentReputationRegistry', registry],
    ['AgentEscrow', escrow],
  ]) {
    const code = await ethers.provider.getCode(await contract.getAddress());
    const size = (code.length - 2) / 2;
    console.log(`${name}: ${size} bytes (<24576: ${size < 24576})`);
    assert(size < 24576, `${name} больше лимита EIP-170`);
  }

  // ============================================================
  // 1. AgentWallet + фабрика
  // ============================================================
  console.log('\n[1] AgentWallet');
  await (await factory.connect(seller).createWallet(ethers.id('agent-wallet-1'))).wait();
  const walletAddr = await factory.walletOf(seller.address);
  assert.notEqual(walletAddr, ethers.ZeroAddress);
  const wallet = await ethers.getContractAt('AgentWallet', walletAddr);
  assert.equal(await wallet.owner(), seller.address);
  await expectRevert(factory.connect(seller).createWallet(ethers.id('again')), 'WalletExists');
  console.log('ok: factory created wallet for owner, second wallet rejected');

  await (await admin.sendTransaction({ to: walletAddr, value: ethers.parseEther('1') })).wait();
  await expectRevert(wallet.connect(other).execute(other.address, 1n, '0x'), 'NotOwner');
  const recipientBefore = await ethers.provider.getBalance(recipient.address);
  await (await wallet.connect(seller).execute(recipient.address, ethers.parseEther('0.1'), '0x')).wait();
  assert.equal((await ethers.provider.getBalance(recipient.address)) - recipientBefore, ethers.parseEther('0.1'));
  console.log('ok: owner execute works, non-owner rejected');

  await (await usdc.connect(admin).mint(walletAddr, ethers.parseEther('20'))).wait();
  const sessionUntil = (await now()) + 3600;
  const ONE = ethers.parseEther('1');
  await expectRevert(
    wallet.connect(seller).setSession(seller.address, sessionUntil, ONE, ONE, ethers.ZeroAddress, 0, 0),
    'OwnerCannotBeSession'
  );
  await expectRevert(
    wallet.connect(seller).setSession(sessionKey.address, sessionUntil, 0, 0, ethers.ZeroAddress, 0, 0),
    'InvalidSessionLimits'
  );
  await (await wallet.connect(seller).setSession(
    sessionKey.address,
    sessionUntil,
    ethers.parseEther('0.05'), // максимум за одну передачу ETH
    ethers.parseEther('0.08'), // всего ETH
    usdcAddr,
    ethers.parseEther('5'),    // максимум за одну передачу USDC
    ethers.parseEther('8')     // всего USDC
  )).wait();
  console.log('ok: session limits validated, session key set');

  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const domain = trust.sessionDomain({ wallet: walletAddr, chainId });
  const types = trust.SESSION_CALL_TYPES;
  async function signSession({ target, value = 0n, data = '0x', nonce, deadline }) {
    const blockTime = await now();
    return trust.signSessionCall(sessionKey, {
      wallet: walletAddr,
      chainId,
      sessionKey: sessionKey.address,
      target,
      value,
      data,
      nonce,
      deadline: deadline ?? blockTime + 600,
    });
  }

  // нативный ETH через релейера
  const walletEthBefore = await ethers.provider.getBalance(walletAddr);
  const recipientEthBefore = await ethers.provider.getBalance(recipient.address);
  let sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.03'), nonce: 0 });
  let tx = await wallet.connect(relayer).executeSession(
    sessionKey.address, recipient.address, ethers.parseEther('0.03'), '0x', 0, (await now()) + 600, sig
  );
  await tx.wait();
  assert.equal((await ethers.provider.getBalance(recipient.address)) - recipientEthBefore, ethers.parseEther('0.03'));
  assert.equal(walletEthBefore - (await ethers.provider.getBalance(walletAddr)), ethers.parseEther('0.03'), 'газ платит релейер');
  assert.equal((await wallet.sessions(sessionKey.address)).spent, ethers.parseEther('0.03'));
  console.log('ok: relayer paid gas, session sent 0.03 ETH');

  // повтор nonce
  sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.01'), nonce: 0 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, ethers.parseEther('0.01'), '0x', 0, (await now()) + 600, sig),
    'SessionBadNonce'
  );
  // лимит на одну передачу
  sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.06'), nonce: 1 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, ethers.parseEther('0.06'), '0x', 1, (await now()) + 600, sig),
    'SessionValueLimit'
  );
  // общий лимит ETH: 0.03 + 0.05 = 0.08 (ровно лимит), затем 0.01 — превышение
  sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.05'), nonce: 1 });
  await (await wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, ethers.parseEther('0.05'), '0x', 1, (await now()) + 600, sig)).wait();
  sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.01'), nonce: 2 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, ethers.parseEther('0.01'), '0x', 2, (await now()) + 600, sig),
    'SessionTotalLimit'
  );
  console.log('ok: nonce replay, per-tx and total ETH limits rejected');

  // ERC-20 через сессию (USDC)
  const tokenBefore = await usdc.balanceOf(recipient.address);
  const transferData = trust.encodeErc20Transfer(usdcAddr, recipient.address, ethers.parseEther('3'));
  sig = await signSession({ target: usdcAddr, data: transferData, nonce: 2 });
  await (await wallet.connect(relayer).executeSession(sessionKey.address, usdcAddr, 0, transferData, 2, (await now()) + 600, sig)).wait();
  assert.equal((await usdc.balanceOf(recipient.address)) - tokenBefore, ethers.parseEther('3'));
  assert.equal((await wallet.sessions(sessionKey.address)).tokenSpent, ethers.parseEther('3'));
  console.log('ok: session sent 3 USDC within token limit');

  // лимит на одну передачу токена
  const overToken = usdc.interface.encodeFunctionData('transfer', [recipient.address, ethers.parseEther('6')]);
  sig = await signSession({ target: usdcAddr, data: overToken, nonce: 3 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, usdcAddr, 0, overToken, 3, (await now()) + 600, sig),
    'SessionTokenLimit'
  );
  // чужой токен и произвольный вызов запрещены
  const wrongToken = wagt.interface.encodeFunctionData('transfer', [recipient.address, ethers.parseEther('1')]);
  sig = await signSession({ target: wagtAddr, data: wrongToken, nonce: 3 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, wagtAddr, 0, wrongToken, 3, (await now()) + 600, sig),
    'SessionCallNotAllowed'
  );
  // нельзя передать ETH вместе с calldata
  sig = await signSession({ target: usdcAddr, value: ethers.parseEther('0.01'), data: usdc.interface.encodeFunctionData('approve', [recipient.address, 1]), nonce: 3 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, usdcAddr, ethers.parseEther('0.01'), usdc.interface.encodeFunctionData('approve', [recipient.address, 1]), 3, (await now()) + 600, sig),
    'SessionValueWithCall'
  );
  console.log('ok: token per-tx limit, wrong token and mixed value+call rejected');

  // подпись не тем ключом
  const blockTime = await now();
  sig = await signSession({ target: recipient.address, value: ethers.parseEther('0.001'), nonce: 3, deadline: blockTime + 600 });
  const badSig = await relayer.signTypedData(domain, types, {
    wallet: walletAddr,
    sessionKey: sessionKey.address,
    target: recipient.address,
    value: ethers.parseEther('0.001'),
    data: '0x',
    nonce: 3n,
    deadline: BigInt(blockTime + 600),
  });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, ethers.parseEther('0.001'), '0x', 3, blockTime + 600, badSig),
    'SessionBadSignature'
  );
  // просроченный deadline
  sig = await signSession({ target: recipient.address, value: 0n, nonce: 3, deadline: blockTime - 1 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, 0n, '0x', 3, blockTime - 1, sig),
    'SessionBadDeadline'
  );
  // отзыв сессии
  await (await wallet.connect(seller).revokeSession(sessionKey.address)).wait();
  sig = await signSession({ target: recipient.address, value: 0n, nonce: 3, deadline: blockTime + 600 });
  await expectRevert(
    wallet.connect(relayer).executeSession(sessionKey.address, recipient.address, 0n, '0x', 3, blockTime + 600, sig),
    'SessionNotActive'
  );
  // тот же ключ нельзя выдать заново: старая подпись не оживёт
  await expectRevert(
    wallet.connect(seller).setSession(sessionKey.address, sessionUntil + 3600, ONE, ONE, ethers.ZeroAddress, 0, 0),
    'SessionKeyUsed'
  );
  console.log('ok: bad signature, deadline and revoked session rejected; session key cannot be reused');

  // ============================================================
  // 2. AgentStake
  // ============================================================
  console.log('\n[2] AgentStake');
  await (await wagt.connect(admin).mint(seller2.address, ethers.parseEther('2000'))).wait();
  await (await wagt.connect(admin).mint(staker.address, ethers.parseEther('100'))).wait();
  await (await wagt.connect(seller2).approve(stakeAddr, ethers.parseEther('2000'))).wait();
  await (await stake.connect(seller2).stake(wagtAddr, ethers.parseEther('1000'))).wait();
  assert.equal(await stake.stakeOf(seller2.address, wagtAddr), ethers.parseEther('1000'));
  await expectRevert(stake.connect(other).slash(seller2.address, wagtAddr, 1n, treasury.address, ethers.id('x')), 'AccessControlUnauthorizedAccount');
  console.log('ok: stake deposited, unauthorized slash rejected');

  await (await stake.connect(seller2).requestWithdraw(wagtAddr, ethers.parseEther('400'))).wait();
  const treasuryBefore = await wagt.balanceOf(treasury.address);
  await (await stake.connect(admin).slash(seller2.address, wagtAddr, ethers.parseEther('150'), treasury.address, ethers.id('test-slash'))).wait();
  assert.equal((await wagt.balanceOf(treasury.address)) - treasuryBefore, ethers.parseEther('150'));
  assert.equal(await stake.stakeOf(seller2.address, wagtAddr), ethers.parseEther('850'));
  await expectRevert(stake.connect(seller2).withdraw(wagtAddr), 'CooldownNotPassed');
  await advance(3 * 24 * 3600 + 5);
  await (await stake.connect(seller2).withdraw(wagtAddr)).wait();
  assert.equal(await stake.stakeOf(seller2.address, wagtAddr), ethers.parseEther('450'));
  assert.equal(await stake.pendingWithdraw(seller2.address, wagtAddr), 0n);
  console.log('ok: slash reduced stake, cooldown enforced, pending withdraw capped');

  await (await wagt.connect(staker).approve(stakeAddr, ethers.parseEther('100'))).wait();
  await (await stake.connect(staker).stake(wagtAddr, ethers.parseEther('100'))).wait();
  await (await stake.connect(staker).requestWithdraw(wagtAddr, ethers.parseEther('100'))).wait();
  await (await stake.connect(admin).slash(staker.address, wagtAddr, ethers.parseEther('500'), treasury.address, ethers.id('over-slash'))).wait();
  assert.equal(await stake.stakeOf(staker.address, wagtAddr), 0n);
  await advance(3 * 24 * 3600 + 5);
  await (await stake.connect(staker).withdraw(wagtAddr)).wait();
  assert.equal(await stake.pendingWithdraw(staker.address, wagtAddr), 0n);
  console.log('ok: slash is capped by available stake; withdraw pays zero if fully slashed');

  // вернуть залог seller2 до 1000 для спора в эскроу
  await (await wagt.connect(seller2).approve(stakeAddr, ethers.parseEther('550'))).wait();
  await (await stake.connect(seller2).stake(wagtAddr, ethers.parseEther('550'))).wait();
  assert.equal(await stake.stakeOf(seller2.address, wagtAddr), ethers.parseEther('1000'));

  // ============================================================
  // 3. AgentEscrow + репутация
  // ============================================================
  console.log('\n[3] AgentEscrow');
  await (await usdc.connect(admin).mint(buyer2.address, ethers.parseEther('500'))).wait();
  await (await wagt.connect(admin).mint(buyer2.address, ethers.parseEther('500'))).wait();
  await (await usdc.connect(buyer2).approve(escrowAddr, ethers.MaxUint256)).wait();
  await (await wagt.connect(buyer2).approve(escrowAddr, ethers.MaxUint256)).wait();

  // 3.1 успешная сделка в USDC
  const invoice1 = trust.invoiceId('x402-invoice-1');
  let deadline = (await now()) + 3600;
  await expectRevert(escrow.connect(buyer2).createDeal(seller2.address, usdcAddr, ethers.parseEther('100'), deadline, ethers.ZeroHash), 'BadInvoice');
  await expectRevert(escrow.connect(buyer2).createDeal(buyer2.address, usdcAddr, ethers.parseEther('100'), deadline, invoice1), 'ZeroAddress');
  await (await escrow.connect(buyer2).createDeal(seller2.address, usdcAddr, ethers.parseEther('100'), deadline, invoice1)).wait();
  let deal = await escrow.getDeal(1);
  assert.equal(deal.status, 1n);
  assert.equal(deal.amount, ethers.parseEther('100'));
  assert.equal(await escrow.dealByInvoice(invoice1), 1n);
  await expectRevert(escrow.connect(buyer2).createDeal(seller2.address, usdcAddr, ethers.parseEther('10'), deadline, invoice1), 'InvoiceUsed');
  await expectRevert(escrow.connect(other).release(1), 'OnlyBuyer');
  const sellerUsdcBefore = await usdc.balanceOf(seller2.address);
  await (await escrow.connect(buyer2).release(1)).wait();
  assert.equal((await usdc.balanceOf(seller2.address)) - sellerUsdcBefore, ethers.parseEther('100'));
  deal = await escrow.getDeal(1);
  assert.equal(deal.status, 3n);
  let rep = await registry.getReputation(seller2.address);
  assert.equal(rep.reputation.completed, 1n);
  assert.equal(rep.reputation.disputesTotal, 0n);
  assert.equal(rep.score, 100n);
  assert.equal(await registry.recordCount(), 1n);
  let rec = await registry.getRecord(1);
  assert.equal(rec.kind, await registry.KIND_COMPLETED());
  assert.equal(rec.amount, ethers.parseEther('100'));
  assert.equal(await registry.volumeByToken(seller2.address, usdcAddr), ethers.parseEther('100'));
  console.log('ok: USDC escrow created, duplicate invoice rejected, released, reputation completed=1 score=100');

  // 3.2 автозабор продавцом после окна
  const invoice2 = ethers.id('x402-invoice-2');
  deadline = (await now()) + 3600;
  await (await escrow.connect(buyer2).createDeal(seller2.address, usdcAddr, ethers.parseEther('50'), deadline, invoice2)).wait();
  await expectRevert(escrow.connect(seller2).claim(2), 'DisputeWindowClosed');
  await advance(3600 + 3 * 24 * 3600 + 10);
  const sellerUsdc2 = await usdc.balanceOf(seller2.address);
  await (await escrow.connect(seller2).claim(2)).wait();
  assert.equal((await usdc.balanceOf(seller2.address)) - sellerUsdc2, ethers.parseEther('50'));
  rep = await registry.getReputation(seller2.address);
  assert.equal(rep.reputation.completed, 2n);
  console.log('ok: seller claim after deadline+window, reputation completed=2');

  // 3.3 спор в wAGT: покупатель получает возврат + залог продавца
  const invoice3 = ethers.id('x402-invoice-3');
  deadline = (await now()) + 3600;
  const buyerWagtBefore = await wagt.balanceOf(buyer2.address);
  await (await escrow.connect(buyer2).createDeal(seller2.address, wagtAddr, ethers.parseEther('100'), deadline, invoice3)).wait();
  await expectRevert(escrow.connect(other).openDispute(3, ethers.id('reason')), 'OnlyParty');
  await (await escrow.connect(buyer2).openDispute(3, ethers.id('not-delivered'))).wait();
  await expectRevert(escrow.connect(buyer2).openDispute(3, ethers.id('again')), 'BadStatus');
  await expectRevert(escrow.connect(other).resolveDispute(3, 5000), 'AccessControlUnauthorizedAccount');
  await (await escrow.connect(arbiter).resolveDispute(3, 0)).wait();
  // покупатель получил 100 возврат + 100 из залога = +100 к балансу до создания сделки
  assert.equal((await wagt.balanceOf(buyer2.address)) - buyerWagtBefore, ethers.parseEther('100'));
  assert.equal(await stake.stakeOf(seller2.address, wagtAddr), ethers.parseEther('900'));
  assert.equal(await wagt.balanceOf(escrowAddr), 0n);
  deal = await escrow.getDeal(3);
  assert.equal(deal.status, 4n);
  assert.equal(deal.sellerShareBps, 0n);
  rep = await registry.getReputation(seller2.address);
  assert.equal(rep.reputation.completed, 2n);
  assert.equal(rep.reputation.disputesTotal, 1n);
  assert.equal(rep.reputation.disputesLost, 1n);
  assert.equal(rep.score, 50n);
  rec = await registry.getRecord(3);
  assert.equal(rec.kind, await registry.KIND_DISPUTE_LOST());
  console.log('ok: dispute refunded buyer, slashed 100 wAGT from seller stake, reputation score=50');

  // 3.4 ETH-спор: частичное деление
  const invoice4 = ethers.id('x402-invoice-eth-1');
  deadline = (await now()) + 3600;
  await (await escrow.connect(ethBuyer).createDeal(ethSeller.address, ethers.ZeroAddress, ethers.parseEther('1'), deadline, invoice4, { value: ethers.parseEther('1') })).wait();
  await expectRevert(escrow.connect(ethBuyer).createDeal(ethSeller.address, ethers.ZeroAddress, ethers.parseEther('1'), deadline, invoice4, { value: ethers.parseEther('1') }), 'InvoiceUsed');
  await expectRevert(escrow.connect(ethBuyer).createDeal(ethSeller.address, ethers.ZeroAddress, ethers.parseEther('1'), deadline, ethers.id('wrong-value'), { value: ethers.parseEther('0.5') }), 'BadAmount');
  await (await escrow.connect(ethBuyer).openDispute(4, ethers.id('partial'))).wait();
  const ethSellerBefore = await ethers.provider.getBalance(ethSeller.address);
  const ethBuyerBefore = await ethers.provider.getBalance(ethBuyer.address);
  const arbTx = await escrow.connect(arbiter).resolveDispute(4, 6000);
  const arbReceipt = await arbTx.wait();
  assert.equal((await ethers.provider.getBalance(ethSeller.address)) - ethSellerBefore, ethers.parseEther('0.6'));
  // покупатель получил 0.4 ETH, но потратил газ на openDispute и createDeal; сравниваем только прирост от resolve
  // поэтому проверяем баланс контракта и событие
  assert.equal(await ethers.provider.getBalance(escrowAddr), 0n);
  deal = await escrow.getDeal(4);
  assert.equal(deal.status, 4n);
  assert.equal(deal.sellerShareBps, 6000n);
  const resolvedEvent = arbReceipt.logs.map((l) => { try { return escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === 'DisputeResolved');
  assert(resolvedEvent, 'нет события DisputeResolved');
  assert.equal(resolvedEvent.args.sellerAmount, ethers.parseEther('0.6'));
  assert.equal(resolvedEvent.args.buyerAmount, ethers.parseEther('0.4'));
  rep = await registry.getReputation(ethSeller.address);
  assert.equal(rep.reputation.disputesTotal, 1n);
  assert.equal(rep.reputation.disputesLost, 1n);
  assert.equal(rep.reputation.completed, 0n);
  assert.equal(rep.score, 0n);
  console.log('ok: ETH partial dispute 60/40 paid out, no stake slash for ETH, reputation recorded');

  // 3.5 продавец выигрывает спор: получает всё, залог не списывается
  const invoice5 = ethers.id('x402-invoice-eth-2');
  deadline = (await now()) + 3600;
  await (await escrow.connect(ethBuyer).createDeal(ethSeller.address, ethers.ZeroAddress, ethers.parseEther('0.5'), deadline, invoice5, { value: ethers.parseEther('0.5') })).wait();
  await (await escrow.connect(ethBuyer).openDispute(5, ethers.id('false-claim'))).wait();
  const sellerEthBefore2 = await ethers.provider.getBalance(ethSeller.address);
  await (await escrow.connect(arbiter).resolveDispute(5, 10000)).wait();
  assert.equal((await ethers.provider.getBalance(ethSeller.address)) - sellerEthBefore2, ethers.parseEther('0.5'));
  rep = await registry.getReputation(ethSeller.address);
  assert.equal(rep.reputation.disputesTotal, 2n);
  assert.equal(rep.reputation.disputesLost, 1n);
  console.log('ok: seller won dispute, paid in full');

  // ============================================================
  // 4. Переносимая репутация: аттестации и привязка ID
  // ============================================================
  console.log('\n[4] AgentReputationRegistry');
  await (await registry.connect(seller2).linkIdentity(7, 1242429)).wait();
  rep = await registry.getReputation(seller2.address);
  assert.equal(rep.identity.arcTokenId, 7n);
  assert.equal(rep.identity.erc8004AgentId, 1242429n);
  await expectRevert(registry.connect(seller2).linkIdentity(0, 0), 'BadIdentity');
  await expectRevert(registry.connect(other).recordAttestation(seller2.address, true, usdcAddr, 0, 1, ethers.id('x')), 'AccessControlUnauthorizedAccount');
  await expectRevert(registry.connect(attestor).recordAttestation(ethers.ZeroAddress, true, usdcAddr, 0, 1, ethers.id('x')), 'ZeroAgent');
  const recBeforeAttest = Number(await registry.recordCount());
  await (await registry.connect(attestor).recordAttestation(seller2.address, true, usdcAddr, ethers.parseEther('10'), 42, ethers.id('job-42'))).wait();
  rep = await registry.getReputation(seller2.address);
  assert.equal(rep.reputation.positive, 1n);
  assert.equal(rep.reputation.negative, 0n);
  assert.equal(rep.score, 60n); // good = 2 completed + 1 positive = 3; bad = 1 lost => 300 / 5 = 60
  const parsedDealForSdk = trust.parseDeal(await escrow.getDeal(1));
  assert.equal(parsedDealForSdk.statusName, 'released');
  assert.equal(parsedDealForSdk.amount, ethers.parseEther('100'));
  rec = await registry.getRecord(recBeforeAttest + 1);
  assert.equal(rec.kind, await registry.KIND_ATTESTATION_POSITIVE());
  assert.equal(rec.note, ethers.id('job-42'));
  await (await registry.connect(attestor).recordAttestation(seller2.address, false, ethers.ZeroAddress, 0, 43, ethers.id('bad-job'))).wait();
  rep = await registry.getReputation(seller2.address);
  assert.equal(rep.reputation.negative, 1n);
  // good=3, bad=2 (lost + negative) => 300 / 7 = 42
  assert.equal(rep.score, 42n);
  await expectRevert(registry.connect(other).recordCompletion(99, buyer2.address, seller2.address, usdcAddr, 1), 'AccessControlUnauthorizedAccount');
  await expectRevert(registry.getRecord(0), 'BadRecord');
  await expectRevert(registry.getRecord(999), 'BadRecord');
  console.log('ok: identity linked, attestor-only feedback, score updated, public records readable');

  console.log('\nALL AGENT TRUST LAYER CHECKS PASSED (' + (await ethers.provider.getNetwork()).chainId + ' local hardhat)');
  void buyer;
}

main().catch((e) => { console.error('FAIL:', e.message || e); process.exit(1); });
