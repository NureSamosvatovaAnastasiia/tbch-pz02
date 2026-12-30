const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DAY = 24 * 60 * 60;
const REVIEW = 3 * DAY;
const TIMEOUT = 14 * DAY;
const AMOUNT = ethers.parseEther("100");
const CID = ethers.id("ipfs:description");
const CID2 = ethers.id("ipfs:delivery");
const CID3 = ethers.id("ipfs:dispute-reason");
const S = { None: 0n, Funded: 1n, Delivered: 2n, Released: 3n, Disputed: 4n, Resolved: 5n, Refunded: 6n };

async function deployFixture() {
  const [admin, client, provider, arbiter, stranger, other] = await ethers.getSigners();

  const token = await (await ethers.getContractFactory("EscrowToken")).deploy(admin.address);
  const registry = await (await ethers.getContractFactory("UserRegistry")).deploy(admin.address);
  const escrow = await (await ethers.getContractFactory("EscrowDeals")).deploy(
    token.target, registry.target, admin.address, REVIEW, TIMEOUT
  );

  await registry.grantRole(await registry.ESCROW_ROLE(), escrow.target);
  await registry.grantRole(await registry.ARBITER_ROLE(), arbiter.address);
  await registry.connect(client).register("Client");
  await registry.connect(provider).register("Provider");

  await token.mint(client.address, ethers.parseEther("10000"));
  await token.connect(client).approve(escrow.target, ethers.MaxUint256);

  return { token, registry, escrow, admin, client, provider, arbiter, stranger, other };
}

/** Створює угоду (client → provider) і повертає її id та дедлайн. */
async function createDeal(f, opts = {}) {
  const amount = opts.amount ?? AMOUNT;
  const duration = opts.duration ?? 7 * DAY;
  const deadline = (await time.latest()) + duration;
  await f.escrow.connect(f.client).createDeal(f.provider.address, amount, deadline, CID);
  return { id: await f.escrow.dealCount(), deadline };
}

/** Угода, роботу за якою здано. */
async function deliver(f, opts = {}) {
  const res = await createDeal(f, opts);
  await f.escrow.connect(f.provider).markDelivered(res.id, CID2);
  const d = await f.escrow.getDeal(res.id);
  return { ...res, deliveredAt: Number(d.deliveredAt) };
}

/** Угода зі спором, відкритим замовником. */
async function dispute(f, opts = {}) {
  const res = await createDeal(f, opts);
  await f.escrow.connect(f.client).openDispute(res.id, CID3);
  const d = await f.escrow.getDeal(res.id);
  return { ...res, openedAt: Number(d.disputeOpenedAt) };
}

module.exports = { DAY, REVIEW, TIMEOUT, AMOUNT, CID, CID2, CID3, S, deployFixture, createDeal, deliver, dispute };
