const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

describe("UserRegistry", () => {
  async function fixture() {
    const [admin, alice, bob, carol, escrowRole] = await ethers.getSigners();
    const registry = await (await ethers.getContractFactory("UserRegistry")).deploy(admin.address);
    await registry.grantRole(await registry.ESCROW_ROLE(), escrowRole.address);
    await registry.connect(alice).register("Alice");
    await registry.connect(bob).register("Bob");
    return { registry, admin, alice, bob, carol, escrowRole };
  }

  it("реєструє користувача, зберігає профіль і подає подію", async () => {
    const { registry, carol } = await loadFixture(fixture);
    await expect(registry.connect(carol).register("Carol"))
      .to.emit(registry, "UserRegistered").withArgs(carol.address, "Carol");
    const p = await registry.getProfile(carol.address);
    expect(p.name).to.equal("Carol");
    expect(p.registered).to.equal(true);
    expect(p.score).to.equal(0n);
    expect(await registry.isRegistered(carol.address)).to.equal(true);
    expect(await registry.userCount()).to.equal(3n);
  });

  it("відхиляє повторну реєстрацію, порожнє та задовге ім'я", async () => {
    const { registry, alice, carol } = await loadFixture(fixture);
    await expect(registry.connect(alice).register("Again"))
      .to.be.revertedWithCustomError(registry, "AlreadyRegistered").withArgs(alice.address);
    await expect(registry.connect(carol).register("")).to.be.revertedWithCustomError(registry, "EmptyName");
    await expect(registry.connect(carol).register("x".repeat(33)))
      .to.be.revertedWithCustomError(registry, "NameTooLong").withArgs(33);
    await registry.connect(carol).register("x".repeat(32)); 
  });

  it("getProfile для незареєстрованого — помилка", async () => {
    const { registry, carol } = await loadFixture(fixture);
    await expect(registry.getProfile(carol.address))
      .to.be.revertedWithCustomError(registry, "NotRegistered").withArgs(carol.address);
    expect(await registry.isRegistered(carol.address)).to.equal(false);
  });

  it("recordCompleted змінює репутацію обох сторін", async () => {
    const { registry, alice, bob, escrowRole } = await loadFixture(fixture);
    const tx = registry.connect(escrowRole).recordCompleted(alice.address, bob.address);
    await expect(tx).to.emit(registry, "ReputationChanged").withArgs(alice.address, 5, 5);
    await expect(tx).to.emit(registry, "ReputationChanged").withArgs(bob.address, 10, 10);
    expect((await registry.getProfile(alice.address)).completedDeals).to.equal(1n);
    expect((await registry.getProfile(bob.address)).completedDeals).to.equal(1n);
  });

  it("recordDispute: переможець отримує бонус, переможений — штраф", async () => {
    const { registry, alice, bob, escrowRole } = await loadFixture(fixture);
    await registry.connect(escrowRole).recordDispute(alice.address, bob.address, alice.address);
    const a = await registry.getProfile(alice.address);
    const b = await registry.getProfile(bob.address);
    expect([a.disputesWon, a.score]).to.deep.equal([1n, 5n]);
    expect([b.disputesLost, b.score]).to.deep.equal([1n, -15n]);

   
    await registry.connect(escrowRole).recordDispute(alice.address, bob.address, bob.address);
    expect((await registry.getProfile(bob.address)).disputesWon).to.equal(1n);
    expect((await registry.getProfile(alice.address)).disputesLost).to.equal(1n);
  });

  it("recordDispute з winner = 0 (нічия) нічого не змінює", async () => {
    const { registry, alice, bob, escrowRole } = await loadFixture(fixture);
    await registry.connect(escrowRole).recordDispute(alice.address, bob.address, ethers.ZeroAddress);
    expect((await registry.getProfile(alice.address)).score).to.equal(0n);
    expect((await registry.getProfile(bob.address)).score).to.equal(0n);
  });

  it("змінювати репутацію може лише ESCROW_ROLE", async () => {
    const { registry, alice, bob, carol } = await loadFixture(fixture);
    const role = await registry.ESCROW_ROLE();
    await expect(registry.connect(carol).recordCompleted(alice.address, bob.address))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount").withArgs(carol.address, role);
    await expect(registry.connect(carol).recordDispute(alice.address, bob.address, alice.address))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount").withArgs(carol.address, role);
  });

  it("isArbiter відображає роль, яку видає адміністратор", async () => {
    const { registry, admin, carol } = await loadFixture(fixture);
    expect(await registry.isArbiter(carol.address)).to.equal(false);
    await registry.connect(admin).grantRole(await registry.ARBITER_ROLE(), carol.address);
    expect(await registry.isArbiter(carol.address)).to.equal(true);
    await expect(registry.connect(carol).grantRole(await registry.ARBITER_ROLE(), carol.address))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
  });

  it("getUsersPage: сторінки, зсув за межі списку, обмеження limit", async () => {
    const { registry } = await loadFixture(fixture);
    const first = await registry.getUsersPage(0, 1);
    expect(first.length).to.equal(1);
    expect(first[0].profile.name).to.equal("Alice");

    const rest = await registry.getUsersPage(1, 10); 
    expect(rest.length).to.equal(1);
    expect(rest[0].profile.name).to.equal("Bob");

    expect((await registry.getUsersPage(5, 10)).length).to.equal(0);
    expect((await registry.getUsersPage(0, 1000)).length).to.equal(2); 
  });
});
