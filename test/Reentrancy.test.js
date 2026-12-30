const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { REVIEW, TIMEOUT, CID, CID2 } = require("./helpers");

const VICTIM_FUNDS = ethers.parseEther("1000");
const ATTACKER_FUNDS = ethers.parseEther("100");

async function vulnerableFixture() {
  const [owner, victim, attackerEOA] = await ethers.getSigners();
  const hook = await (await ethers.getContractFactory("HookToken")).deploy();
  const target = await (await ethers.getContractFactory("VulnerableEscrow")).deploy(hook.target);
  const attacker = await (await ethers.getContractFactory("ReentrancyAttacker", attackerEOA)).deploy(target.target, hook.target);

  await hook.mint(victim.address, VICTIM_FUNDS);
  await hook.connect(victim).approve(target.target, VICTIM_FUNDS);
  await target.connect(victim).deposit(VICTIM_FUNDS);

  await hook.mint(attacker.target, ATTACKER_FUNDS);
  await attacker.connect(attackerEOA).execute(hook.target, hook.interface.encodeFunctionData("approve", [target.target, ATTACKER_FUNDS]));
  await attacker.connect(attackerEOA).execute(target.target, target.interface.encodeFunctionData("deposit", [ATTACKER_FUNDS]));
  return { hook, target, attacker, attackerEOA, victim };
}

async function protectedFixture() {
  const [owner, victim, victimProvider, attackerEOA] = await ethers.getSigners();
  const hook = await (await ethers.getContractFactory("HookToken")).deploy();
  const registry = await (await ethers.getContractFactory("UserRegistry")).deploy(owner.address);
  const target = await (await ethers.getContractFactory("EscrowDeals")).deploy(hook.target, registry.target, owner.address, REVIEW, TIMEOUT);
  await registry.grantRole(await registry.ESCROW_ROLE(), target.target);
  const attacker = await (await ethers.getContractFactory("ReentrancyAttacker", attackerEOA)).deploy(target.target, hook.target);

  for (const [signer, name] of [[victim, "Victim"], [victimProvider, "VictimProvider"], [attackerEOA, "AttackerClient"]]) {
    await registry.connect(signer).register(name);
  }
  await attacker.connect(attackerEOA).execute(registry.target, registry.interface.encodeFunctionData("register", ["AttackerContract"]));

  const deadline = (await time.latest()) + 30 * 24 * 3600;

  await hook.mint(victim.address, VICTIM_FUNDS);
  await hook.connect(victim).approve(target.target, VICTIM_FUNDS);
  await target.connect(victim).createDeal(victimProvider.address, VICTIM_FUNDS, deadline, CID);

  await hook.mint(attackerEOA.address, ATTACKER_FUNDS);
  await hook.connect(attackerEOA).approve(target.target, ATTACKER_FUNDS);
  await target.connect(attackerEOA).createDeal(attacker.target, ATTACKER_FUNDS, deadline, CID);
  await attacker.connect(attackerEOA).execute(target.target, target.interface.encodeFunctionData("markDelivered", [2, CID2]));
  await target.connect(attackerEOA).confirmDelivery(2);

  return { hook, target, attacker, attackerEOA, victim };
}

describe("Атака повторного входу (reentrancy)", () => {
  it("ВРАЗЛИВА версія: атакувальник викрадає кошти інших користувачів", async () => {
    const f = await loadFixture(vulnerableFixture);
    expect(await f.hook.balanceOf(f.target.target)).to.equal(VICTIM_FUNDS + ATTACKER_FUNDS);

    await f.attacker.connect(f.attackerEOA).attack();

    expect(await f.hook.balanceOf(f.attacker.target)).to.equal(VICTIM_FUNDS + ATTACKER_FUNDS);
    expect(await f.hook.balanceOf(f.target.target)).to.equal(0n);
    expect(await f.attacker.reentries()).to.equal(10n);
  
    expect(await f.target.pendingWithdrawals(f.victim.address)).to.equal(VICTIM_FUNDS);
  });

  it("ЗАХИЩЕНА версія (EscrowDeals): та сама атака відбита", async () => {
    const f = await loadFixture(protectedFixture);
    expect(await f.target.pendingWithdrawals(f.attacker.target)).to.equal(ATTACKER_FUNDS);

    await f.attacker.connect(f.attackerEOA).attack();

    expect(await f.hook.balanceOf(f.attacker.target)).to.equal(ATTACKER_FUNDS);
    expect(await f.hook.balanceOf(f.target.target)).to.equal(VICTIM_FUNDS);
    expect(await f.attacker.reentries()).to.equal(0n);
    expect(await f.attacker.failedReentries()).to.equal(1n);
  });

  it("захищена версія: повторний withdraw() після виплати — помилка", async () => {
    const f = await loadFixture(protectedFixture);
    await f.attacker.connect(f.attackerEOA).attack();
    await expect(f.attacker.connect(f.attackerEOA).attack())
      .to.be.revertedWithCustomError(f.target, "NothingToWithdraw");
  });
});
