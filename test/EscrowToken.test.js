const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("EscrowToken", () => {
  async function fixture() {
    const [owner, user] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("EscrowToken")).deploy(owner.address);
    return { token, owner, user };
  }

  it("має правильні метадані та власника", async () => {
    const { token, owner } = await loadFixture(fixture);
    expect(await token.name()).to.equal("EscrowPay Token");
    expect(await token.symbol()).to.equal("EPT");
    expect(await token.owner()).to.equal(owner.address);
  });

  it("claim() видає 1000 EPT і генерує подію", async () => {
    const { token, user } = await loadFixture(fixture);
    await expect(token.connect(user).claim())
      .to.emit(token, "Claimed").withArgs(user.address, ethers.parseEther("1000"));
    expect(await token.balanceOf(user.address)).to.equal(ethers.parseEther("1000"));
  });

  it("claim() відхиляється до завершення cooldown і працює рівно після нього", async () => {
    const { token, user } = await loadFixture(fixture);
    await token.connect(user).claim();
    const last = await token.lastClaim(user.address);
    const next = last + (await token.CLAIM_COOLDOWN());

    await time.setNextBlockTimestamp(next - 1n);
    await expect(token.connect(user).claim()).to.be.revertedWithCustomError(token, "ClaimTooSoon").withArgs(next);

    await time.setNextBlockTimestamp(next);
    await token.connect(user).claim();
    expect(await token.balanceOf(user.address)).to.equal(ethers.parseEther("2000"));
  });

  it("mint() доступний лише власнику", async () => {
    const { token, owner, user } = await loadFixture(fixture);
    await expect(token.connect(user).mint(user.address, 1n))
      .to.be.revertedWithCustomError(token, "OwnableUnauthorizedAccount").withArgs(user.address);
    await token.connect(owner).mint(user.address, 5n);
    expect(await token.balanceOf(user.address)).to.equal(5n);
  });
});
