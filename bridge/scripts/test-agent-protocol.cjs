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
  const xflow = await import(pathToFileURL(path.join(__dirname, '..', 'sdk', 'x402-escrow.mjs')).href);
  assert.equal(trust.invoiceId('check'), ethers.id('check'));
  assert.equal(trust.usdcAmount('1.5'), 1_500_000n);
  await expectRevert(Promise.resolve().then(() => trust.usdcAmount('1.1234567')), 'USDC');
  const signers = await ethers.getSigners();
  const [admin, arbiter, buyer, seller, buyer2, seller2, attestor, relayer, sessionKey, other, treasury] = signers;
  const recipient = signers[11];
  const staker = signers[12];
  const ethSeller = signers[13];
  const ethBuyer = signers[14];
  const blockBuyer = signers[15];
  const blockSeller = signers[16];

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

  // 3.6 безопасные выплаты: получатель не принимает ETH или токен
  console.log('\n[3.6] AgentEscrow safe payouts');
  const RejectParty = await ethers.getContractFactory('RejectEthParty');
  const rejectSeller = await RejectParty.deploy();
  await rejectSeller.waitForDeployment();
  const rejectBuyer = await RejectParty.deploy();
  await rejectBuyer.waitForDeployment();
  const rejectSellerAddr = await rejectSeller.getAddress();
  const rejectBuyerAddr = await rejectBuyer.getAddress();

  async function findEvent(receipt, contract, name) {
    return receipt.logs
      .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === name);
  }

  // 3.6.1 release: продавец-контракт не принимает ETH -> выплата в pendingPayout, сделка завершена
  let inv = ethers.id('reject-eth-release');
  deadline = (await now()) + 3600;
  await (await escrow.connect(ethBuyer).createDeal(
    rejectSellerAddr, ethers.ZeroAddress, ethers.parseEther('0.2'), deadline, inv,
    { value: ethers.parseEther('0.2') }
  )).wait();
  const dealRelease = Number(await escrow.dealCount());
  const releaseReceipt = await (await escrow.connect(ethBuyer).release(dealRelease)).wait();
  deal = await escrow.getDeal(dealRelease);
  assert.equal(deal.status, 3n);
  assert.equal(await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr), ethers.parseEther('0.2'));
  const queuedEvent = await findEvent(releaseReceipt, escrow, 'PayoutQueued');
  assert(queuedEvent, 'нет события PayoutQueued');
  assert.equal(queuedEvent.args.token, ethers.ZeroAddress);
  assert.equal(queuedEvent.args.recipient, rejectSellerAddr);
  assert.equal(queuedEvent.args.amount, ethers.parseEther('0.2'));
  rep = await registry.getReputation(rejectSellerAddr);
  assert.equal(rep.reputation.completed, 1n);
  // на себя забрать нельзя (контракт не принимает ETH), сумма остаётся в pendingPayout
  let pullFailed = false;
  try {
    await rejectSeller.pull.staticCall(escrowAddr, ethers.ZeroAddress, rejectSellerAddr);
  } catch {
    pullFailed = true;
  }
  assert(pullFailed, 'вывод на контракт, не принимающий ETH, должен откатываться');
  assert.equal(await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr), ethers.parseEther('0.2'));
  // получить на другой адрес (treasury) можно
  const treasuryEthBefore = await ethers.provider.getBalance(treasury.address);
  await (await rejectSeller.pull(escrowAddr, ethers.ZeroAddress, treasury.address)).wait();
  assert.equal((await ethers.provider.getBalance(treasury.address)) - treasuryEthBefore, ethers.parseEther('0.2'));
  assert.equal(await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr), 0n);
  await expectRevert(escrow.connect(blockSeller).withdrawPayout(ethers.ZeroAddress, blockSeller.address), 'NothingToWithdraw');
  console.log('ok: release to ETH-rejecting seller queued payout, seller pulled it to another address');

  // 3.6.2 claim: продавец-контракт не принимает ETH -> claim проходит, выплата в pendingPayout
  inv = ethers.id('reject-eth-claim');
  deadline = (await now()) + 3600;
  await (await escrow.connect(ethBuyer).createDeal(
    rejectSellerAddr, ethers.ZeroAddress, ethers.parseEther('0.1'), deadline, inv,
    { value: ethers.parseEther('0.1') }
  )).wait();
  const dealClaim = Number(await escrow.dealCount());
  await advance(3600 + 3 * 24 * 3600 + 10);
  const sellerPendingBefore = await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr);
  await (await rejectSeller.claimDeal(escrowAddr, dealClaim)).wait();
  deal = await escrow.getDeal(dealClaim);
  assert.equal(deal.status, 3n);
  assert.equal(
    (await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr)) - sellerPendingBefore,
    ethers.parseEther('0.1')
  );
  const treasuryEthBefore2 = await ethers.provider.getBalance(treasury.address);
  await (await rejectSeller.pull(escrowAddr, ethers.ZeroAddress, treasury.address)).wait();
  assert.equal((await ethers.provider.getBalance(treasury.address)) - treasuryEthBefore2, ethers.parseEther('0.1'));
  console.log('ok: claim by ETH-rejecting seller passes, payout queued and pulled later');

  // 3.6.3 спор: покупатель-контракт не принимает ETH -> возврат в pendingPayout, спор закрыт
  inv = ethers.id('reject-eth-dispute-buyer');
  deadline = (await now()) + 3600;
  await (await rejectBuyer.createEthDeal(escrowAddr, ethSeller.address, deadline, inv, {
    value: ethers.parseEther('0.3'),
  })).wait();
  const dealDisputeBuyer = Number(await escrow.dealCount());
  await (await rejectBuyer.openDisputeDeal(escrowAddr, dealDisputeBuyer, ethers.id('reject-refund'))).wait();
  const sellerEthBefore3 = await ethers.provider.getBalance(ethSeller.address);
  await (await escrow.connect(arbiter).resolveDispute(dealDisputeBuyer, 4000)).wait();
  assert.equal((await ethers.provider.getBalance(ethSeller.address)) - sellerEthBefore3, ethers.parseEther('0.12'));
  assert.equal(await escrow.pendingPayout(ethers.ZeroAddress, rejectBuyerAddr), ethers.parseEther('0.18'));
  deal = await escrow.getDeal(dealDisputeBuyer);
  assert.equal(deal.status, 4n);
  assert.equal(deal.sellerShareBps, 4000n);
  const treasuryEthBefore3 = await ethers.provider.getBalance(treasury.address);
  await (await rejectBuyer.pull(escrowAddr, ethers.ZeroAddress, treasury.address)).wait();
  assert.equal((await ethers.provider.getBalance(treasury.address)) - treasuryEthBefore3, ethers.parseEther('0.18'));
  console.log('ok: dispute refund to ETH-rejecting buyer queued, seller paid, buyer pulled refund');

  // 3.6.4 спор: продавец-контракт не принимает ETH -> его доля в pendingPayout, покупатель получает сразу
  inv = ethers.id('reject-eth-dispute-seller');
  deadline = (await now()) + 3600;
  await (await escrow.connect(ethBuyer).createDeal(
    rejectSellerAddr, ethers.ZeroAddress, ethers.parseEther('0.2'), deadline, inv,
    { value: ethers.parseEther('0.2') }
  )).wait();
  const dealDisputeSeller = Number(await escrow.dealCount());
  await (await escrow.connect(ethBuyer).openDispute(dealDisputeSeller, ethers.id('partial-reject'))).wait();
  const sellerPendingBefore2 = await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr);
  const buyerEthBefore4 = await ethers.provider.getBalance(ethBuyer.address);
  const arbTx4 = await escrow.connect(arbiter).resolveDispute(dealDisputeSeller, 5000);
  const arbReceipt4 = await arbTx4.wait();
  // газ платит арбитр, поэтому покупатель получает ровно 0.1 ETH
  assert.equal((await ethers.provider.getBalance(ethBuyer.address)) - buyerEthBefore4, ethers.parseEther('0.1'));
  assert.equal(
    (await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr)) - sellerPendingBefore2,
    ethers.parseEther('0.1')
  );
  const resolvedEvent4 = await findEvent(arbReceipt4, escrow, 'DisputeResolved');
  assert(resolvedEvent4, 'нет события DisputeResolved');
  assert.equal(resolvedEvent4.args.sellerAmount, ethers.parseEther('0.1'));
  assert.equal(resolvedEvent4.args.buyerAmount, ethers.parseEther('0.1'));
  const treasuryEthBefore4 = await ethers.provider.getBalance(treasury.address);
  await (await rejectSeller.pull(escrowAddr, ethers.ZeroAddress, treasury.address)).wait();
  assert.equal((await ethers.provider.getBalance(treasury.address)) - treasuryEthBefore4, ethers.parseEther('0.1'));
  console.log('ok: dispute share to ETH-rejecting seller queued, buyer paid at once, seller pulled share');

  // 3.6.5 токен с чёрным списком (как USDC Circle): получатель заблокирован -> выплата в pendingPayout
  const BlockingToken = await ethers.getContractFactory('BlockingToken');
  const blocking = await BlockingToken.deploy();
  await blocking.waitForDeployment();
  const blockingAddr = await blocking.getAddress();
  await (await blocking.mint(blockBuyer.address, ethers.parseEther('100'))).wait();
  await (await blocking.connect(blockBuyer).approve(escrowAddr, ethers.MaxUint256)).wait();
  await (await blocking.setBlocked(blockSeller.address, true)).wait();
  inv = ethers.id('blocked-token-release');
  deadline = (await now()) + 3600;
  await (await escrow.connect(blockBuyer).createDeal(
    blockSeller.address, blockingAddr, ethers.parseEther('40'), deadline, inv
  )).wait();
  const dealBlockedRelease = Number(await escrow.dealCount());
  const blockedReleaseReceipt = await (await escrow.connect(blockBuyer).release(dealBlockedRelease)).wait();
  deal = await escrow.getDeal(dealBlockedRelease);
  assert.equal(deal.status, 3n);
  assert.equal(await escrow.pendingPayout(blockingAddr, blockSeller.address), ethers.parseEther('40'));
  assert.equal(await blocking.balanceOf(escrowAddr), ethers.parseEther('40'));
  const blockedQueued = await findEvent(blockedReleaseReceipt, escrow, 'PayoutQueued');
  assert(blockedQueued, 'нет события PayoutQueued для токена');
  assert.equal(blockedQueued.args.token, blockingAddr);
  assert.equal(blockedQueued.args.amount, ethers.parseEther('40'));
  // забрать на заблокированный адрес нельзя
  let blockedPullFailed = false;
  try {
    await escrow.connect(blockSeller).withdrawPayout.staticCall(blockingAddr, blockSeller.address);
  } catch {
    blockedPullFailed = true;
  }
  assert(blockedPullFailed, 'вывод на заблокированный адрес должен откатываться');
  assert.equal(await escrow.pendingPayout(blockingAddr, blockSeller.address), ethers.parseEther('40'));
  const treasuryTokBefore = await blocking.balanceOf(treasury.address);
  await (await escrow.connect(blockSeller).withdrawPayout(blockingAddr, treasury.address)).wait();
  assert.equal((await blocking.balanceOf(treasury.address)) - treasuryTokBefore, ethers.parseEther('40'));
  assert.equal(await escrow.pendingPayout(blockingAddr, blockSeller.address), 0n);
  console.log('ok: blocked token recipient got pending payout, pulled to another address');

  // 3.6.6 спор в токене: покупатель заблокирован -> возврат в pendingPayout, продавец получает долю сразу
  await (await blocking.setBlocked(blockSeller.address, false)).wait();
  await (await blocking.setBlocked(blockBuyer.address, true)).wait();
  inv = ethers.id('blocked-token-dispute');
  deadline = (await now()) + 3600;
  await (await escrow.connect(blockBuyer).createDeal(
    blockSeller.address, blockingAddr, ethers.parseEther('30'), deadline, inv
  )).wait();
  const dealBlockedDispute = Number(await escrow.dealCount());
  await (await escrow.connect(blockBuyer).openDispute(dealBlockedDispute, ethers.id('blocked-refund'))).wait();
  const sellerTokBefore = await blocking.balanceOf(blockSeller.address);
  await (await escrow.connect(arbiter).resolveDispute(dealBlockedDispute, 2000)).wait();
  assert.equal((await blocking.balanceOf(blockSeller.address)) - sellerTokBefore, ethers.parseEther('6'));
  assert.equal(await escrow.pendingPayout(blockingAddr, blockBuyer.address), ethers.parseEther('24'));
  deal = await escrow.getDeal(dealBlockedDispute);
  assert.equal(deal.status, 4n);
  const treasuryTokBefore2 = await blocking.balanceOf(treasury.address);
  await (await escrow.connect(blockBuyer).withdrawPayout(blockingAddr, treasury.address)).wait();
  assert.equal((await blocking.balanceOf(treasury.address)) - treasuryTokBefore2, ethers.parseEther('24'));
  assert.equal(await escrow.pendingPayout(blockingAddr, blockBuyer.address), 0n);
  console.log('ok: blocked buyer refund queued in dispute, seller paid, buyer pulled refund');

  // 3.6.7 токен, который возвращает false вместо revert -> выплата тоже в pendingPayout
  const FalseToken = await ethers.getContractFactory('RejectingTransferToken');
  const falseTok = await FalseToken.deploy();
  await falseTok.waitForDeployment();
  const falseTokAddr = await falseTok.getAddress();
  await (await falseTok.mint(blockBuyer.address, ethers.parseEther('10'))).wait();
  await (await falseTok.connect(blockBuyer).approve(escrowAddr, ethers.MaxUint256)).wait();
  await (await falseTok.setRejecting(blockSeller.address, true)).wait();
  inv = ethers.id('false-return-token');
  deadline = (await now()) + 3600;
  await (await escrow.connect(blockBuyer).createDeal(
    blockSeller.address, falseTokAddr, ethers.parseEther('10'), deadline, inv
  )).wait();
  const dealFalseToken = Number(await escrow.dealCount());
  await (await escrow.connect(blockBuyer).release(dealFalseToken)).wait();
  assert.equal(await escrow.pendingPayout(falseTokAddr, blockSeller.address), ethers.parseEther('10'));
  assert.equal(await falseTok.balanceOf(escrowAddr), ethers.parseEther('10'));
  const treasuryFalseBefore = await falseTok.balanceOf(treasury.address);
  await (await escrow.connect(blockSeller).withdrawPayout(falseTokAddr, treasury.address)).wait();
  assert.equal((await falseTok.balanceOf(treasury.address)) - treasuryFalseBefore, ethers.parseEther('10'));
  console.log('ok: token returning false on transfer queued payout, release passed, pulled later');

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

  // ============================================================
  // 5. Сценарий x402: счёт с invoiceId, депозит, проверка, подтверждение работы
  // ============================================================
  console.log('\n[5] x402 escrow flow');
  const flowSeller = signers[17];
  const flowBuyer = signers[18];
  const flowChainId = Number((await ethers.provider.getNetwork()).chainId);
  const usdcAmt = trust.usdcAmount('1.5');
  const flowNow = await now();
  const invoiceUsdc = xflow.createInvoice({
    escrow: escrowAddr,
    seller: flowSeller.address,
    token: usdcAddr,
    amount: usdcAmt,
    deadline: flowNow + 3600,
    label: 'x402-order-1',
    chainId: flowChainId,
    now: flowNow,
  });
  assert.equal(invoiceUsdc.invoiceId, ethers.id('x402-order-1'));
  assert.equal(invoiceUsdc.kind, xflow.INVOICE_KIND);
  assert.equal(invoiceUsdc.network, 'eip155:' + flowChainId);
  assert.equal(invoiceUsdc.amount, usdcAmt.toString());
  const invoiceUsdcParsed = xflow.parseInvoice(xflow.invoiceJson(invoiceUsdc));
  assert.equal(invoiceUsdcParsed.amount, usdcAmt);
  assert.equal(invoiceUsdcParsed.deadline, flowNow + 3600);
  assert.equal(invoiceUsdcParsed.seller, flowSeller.address);
  assert.equal(invoiceUsdcParsed.escrow, escrowAddr);
  const invRandA = xflow.createInvoice({ escrow: escrowAddr, seller: flowSeller.address, token: usdcAddr, amount: 1000000n, deadline: flowNow + 3600, chainId: flowChainId, now: flowNow });
  const invRandB = xflow.createInvoice({ escrow: escrowAddr, seller: flowSeller.address, token: usdcAddr, amount: 1000000n, deadline: flowNow + 3600, chainId: flowChainId, now: flowNow });
  assert.notEqual(invRandA.invoiceId, invRandB.invoiceId, 'invoiceId без метки должен быть случайным');
  await expectRevert(Promise.resolve().then(() => xflow.createInvoice({
    escrow: escrowAddr, seller: flowSeller.address, token: usdcAddr, amount: 0n, deadline: flowNow + 3600, chainId: flowChainId, now: flowNow,
  })), 'amount');
  await expectRevert(Promise.resolve().then(() => xflow.createInvoice({
    escrow: escrowAddr, seller: flowSeller.address, token: usdcAddr, amount: 1n, deadline: flowNow - 1, chainId: flowChainId, now: flowNow,
  })), 'deadline');
  let badInvoiceRejected = false;
  try { xflow.parseInvoice({ ...invoiceUsdc, kind: 'other-kind' }); } catch { badInvoiceRejected = true; }
  assert(badInvoiceRejected, 'parseInvoice должен отвергать чужой kind');
  let zeroIdRejected = false;
  try { xflow.parseInvoice({ ...invoiceUsdc, invoiceId: ethers.ZeroHash }); } catch { zeroIdRejected = true; }
  assert(zeroIdRejected, 'parseInvoice должен отвергать нулевой invoiceId');
  console.log('ok: invoice created with unique invoiceId, validated and parsed; bad invoice rejected');

  // до оплаты депозита нет
  let dep = await xflow.checkDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider });
  assert.equal(dep.ok, false);
  assert.equal(dep.reason, 'not_found');
  const waitNone = await xflow.waitForDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider, timeoutMs: 80, intervalMs: 20 });
  assert.equal(waitNone.ok, false);
  assert.equal(waitNone.reason, 'timeout');
  console.log('ok: deposit check reports not_found, waitForDeposit times out before payment');

  // покупатель платит по счёту (USDC): approve + createDeal
  await (await usdc.connect(admin).mint(flowBuyer.address, ethers.parseEther('50'))).wait();
  const paid = await xflow.payInvoice({ escrow: escrowAddr, invoice: invoiceUsdc, signer: flowBuyer });
  assert(paid.approveTxHash, 'payInvoice должен сделать approve токена');
  assert(paid.dealId > 0);
  const paidDeal = await escrow.getDeal(paid.dealId);
  assert.equal(paidDeal.buyer, flowBuyer.address);
  assert.equal(paidDeal.seller, flowSeller.address);
  assert.equal(paidDeal.token, usdcAddr);
  assert.equal(paidDeal.amount, usdcAmt);
  assert.equal(paidDeal.invoiceId, invoiceUsdc.invoiceId);
  assert.equal(paidDeal.status, 1n);
  assert.equal(await escrow.dealByInvoice(invoiceUsdc.invoiceId), BigInt(paid.dealId));
  await expectRevert(xflow.payInvoice({ escrow: escrowAddr, invoice: invoiceUsdc, signer: flowBuyer }), 'invoice_already_used');
  await expectRevert(xflow.payInvoice({ escrow: escrowAddr, invoice: invoiceUsdc, signer: flowSeller }), 'buyer_is_seller');
  console.log('ok: payInvoice approved token and funded escrow with unique invoiceId; reuse rejected');

  // продавец проверяет депозит: поля сделки сверяются со счётом
  dep = await xflow.checkDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider, buyer: flowBuyer.address });
  assert.equal(dep.ok, true);
  assert.equal(dep.reason, null);
  assert.equal(dep.dealId, paid.dealId);
  assert.equal(dep.deal.statusName, 'funded');
  assert.equal(dep.deal.seller, flowSeller.address);
  assert.equal(dep.invoiceId, invoiceUsdc.invoiceId);
  dep = await xflow.checkDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider, buyer: other.address });
  assert.equal(dep.ok, false);
  assert.equal(dep.reason, 'buyer_mismatch');
  const mismatchCases = [
    [{ ...invoiceUsdc, amount: String(usdcAmt + 1n) }, 'amount_mismatch'],
    [{ ...invoiceUsdc, seller: other.address }, 'seller_mismatch'],
    [{ ...invoiceUsdc, token: wagtAddr }, 'token_mismatch'],
    [{ ...invoiceUsdc, deadline: invoiceUsdc.deadline + 1 }, 'deadline_mismatch'],
  ];
  for (const [tampered, reason] of mismatchCases) {
    dep = await xflow.checkDeposit({ escrow: escrowAddr, invoice: tampered, provider: ethers.provider });
    assert.equal(dep.ok, false, `ожидал отказ: ${reason}`);
    assert.equal(dep.reason, reason);
  }
  dep = await xflow.checkDeposit({ escrow: stakeAddr, invoice: invoiceUsdc, provider: ethers.provider });
  assert.equal(dep.ok, false);
  assert.equal(dep.reason, 'escrow_mismatch');
  const waited = await xflow.waitForDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider, timeoutMs: 200, intervalMs: 20 });
  assert.equal(waited.ok, true);
  assert.equal(waited.dealId, paid.dealId);
  console.log('ok: deposit check verifies escrow, seller, token, amount, deadline and buyer against invoice');

  // подтверждение работы покупателем (release)
  await expectRevert(xflow.confirmWork({ escrow: escrowAddr, dealId: paid.dealId, signer: flowSeller }), 'only_buyer');
  const sellerUsdcFlowBefore = await usdc.balanceOf(flowSeller.address);
  const confirmed = await xflow.confirmWork({ escrow: escrowAddr, dealId: paid.dealId, signer: flowBuyer });
  assert.equal(confirmed.status, 3);
  assert.equal(confirmed.statusName, 'released');
  assert.equal(confirmed.sellerPendingPayout, 0n);
  assert.equal((await usdc.balanceOf(flowSeller.address)) - sellerUsdcFlowBefore, usdcAmt);
  const flowRep = await registry.getReputation(flowSeller.address);
  assert.equal(flowRep.reputation.completed, 1n);
  assert.equal(flowRep.score, 100n);
  await expectRevert(xflow.confirmWork({ escrow: escrowAddr, dealId: paid.dealId, signer: flowBuyer }), 'bad_status');
  dep = await xflow.checkDeposit({ escrow: escrowAddr, invoice: invoiceUsdc, provider: ethers.provider });
  assert.equal(dep.ok, false);
  assert.equal(dep.reason, 'already_released');
  console.log('ok: confirmWork released payment to seller and recorded reputation; repeat rejected');

  // ETH-счёт: продавец-контракт не принимает ETH -> подтверждение работы проходит, выплата в pendingPayout
  const invEth = xflow.createInvoice({
    escrow: escrowAddr, seller: rejectSellerAddr, token: 'eth', amount: ethers.parseEther('0.05'),
    deadline: (await now()) + 3600, label: 'x402-eth-order', chainId: flowChainId,
  });
  assert.equal(invEth.token, ethers.ZeroAddress);
  const paidEth = await xflow.payInvoice({ escrow: escrowAddr, invoice: invEth, signer: flowBuyer });
  const depEth = await xflow.checkDeposit({ escrow: escrowAddr, invoice: invEth, provider: ethers.provider });
  assert.equal(depEth.ok, true);
  assert.equal(depEth.deal.token, ethers.ZeroAddress);
  assert.equal(depEth.deal.amount, ethers.parseEther('0.05'));
  const pendingBeforeEth = await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr);
  const confirmedEth = await xflow.confirmWork({ escrow: escrowAddr, dealId: paidEth.dealId, signer: flowBuyer });
  assert.equal(confirmedEth.status, 3);
  assert.equal(confirmedEth.sellerPendingPayout - pendingBeforeEth, ethers.parseEther('0.05'));
  assert.equal((await escrow.pendingPayout(ethers.ZeroAddress, rejectSellerAddr)) - pendingBeforeEth, ethers.parseEther('0.05'));
  console.log('ok: x402 ETH invoice paid and confirmed; rejecting seller got pendingPayout');

  // автозабор продавцом после deadline + disputeWindow
  const invClaim = xflow.createInvoice({
    escrow: escrowAddr, seller: flowSeller.address, token: usdcAddr, amount: trust.usdcAmount('2'),
    deadline: (await now()) + 3600, label: 'x402-claim-order', chainId: flowChainId,
  });
  const paidClaim = await xflow.payInvoice({ escrow: escrowAddr, invoice: invClaim, signer: flowBuyer });
  await expectRevert(xflow.claimPayment({ escrow: escrowAddr, dealId: paidClaim.dealId, signer: flowSeller }), 'dispute_window_closed');
  await expectRevert(xflow.claimPayment({ escrow: escrowAddr, dealId: paidClaim.dealId, signer: flowBuyer }), 'only_seller');
  await advance(3600 + 3 * 24 * 3600 + 10);
  const sellerUsdcClaimBefore = await usdc.balanceOf(flowSeller.address);
  const claimed = await xflow.claimPayment({ escrow: escrowAddr, dealId: paidClaim.dealId, signer: flowSeller });
  assert.equal(claimed.status, 3);
  assert.equal(claimed.statusName, 'released');
  assert.equal((await usdc.balanceOf(flowSeller.address)) - sellerUsdcClaimBefore, trust.usdcAmount('2'));
  console.log('ok: seller claimPayment passed only after deadline+window');

  console.log('\nALL AGENT TRUST LAYER CHECKS PASSED (' + (await ethers.provider.getNetwork()).chainId + ' local hardhat)');
  void buyer;
}

main().catch((e) => { console.error('FAIL:', e.message || e); process.exit(1); });
