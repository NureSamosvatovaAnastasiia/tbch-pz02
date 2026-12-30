const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");
const { DAY, REVIEW, TIMEOUT, AMOUNT, CID, CID2, CID3, S, deployFixture, createDeal, deliver, dispute } = H;

describe("EscrowDeals", () => {

  describe("конструктор", () => {
    it("зберігає параметри та призначає ролі", async () => {
      const { escrow, token, registry, admin } = await loadFixture(deployFixture);
      expect(await escrow.token()).to.equal(token.target);
      expect(await escrow.registry()).to.equal(registry.target);
      expect(await escrow.reviewPeriod()).to.equal(BigInt(REVIEW));
      expect(await escrow.arbiterTimeout()).to.equal(BigInt(TIMEOUT));
      expect(await escrow.hasRole(await escrow.PAUSER_ROLE(), admin.address)).to.equal(true);
      expect(await escrow.hasRole(await escrow.DEFAULT_ADMIN_ROLE(), admin.address)).to.equal(true);
    });

    it("відхиляє нульові адреси та нульові періоди", async () => {
      const { escrow, token, registry, admin } = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("EscrowDeals");
      const z = ethers.ZeroAddress;
      await expect(F.deploy(z, registry.target, admin.address, REVIEW, TIMEOUT)).to.be.revertedWithCustomError(escrow, "ZeroAddress");
      await expect(F.deploy(token.target, z, admin.address, REVIEW, TIMEOUT)).to.be.revertedWithCustomError(escrow, "ZeroAddress");
      await expect(F.deploy(token.target, registry.target, z, REVIEW, TIMEOUT)).to.be.revertedWithCustomError(escrow, "ZeroAddress");
      await expect(F.deploy(token.target, registry.target, admin.address, 0, TIMEOUT)).to.be.revertedWithCustomError(escrow, "InvalidParameters");
      await expect(F.deploy(token.target, registry.target, admin.address, REVIEW, 0)).to.be.revertedWithCustomError(escrow, "InvalidParameters");
    });
  });

  describe("createDeal", () => {
    it("створює угоду, переказує кошти в ескроу, генерує подію", async () => {
      const { escrow, token, client, provider } = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + 7 * DAY;
      const tx = escrow.connect(client).createDeal(provider.address, AMOUNT, deadline, CID);

      await expect(tx).to.emit(escrow, "DealCreated")
        .withArgs(1, client.address, provider.address, AMOUNT, deadline, CID);
      await expect(tx).to.changeTokenBalances(token, [client.address, escrow.target], [-AMOUNT, AMOUNT]);

      const d = await escrow.getDeal(1);
      expect(d.client).to.equal(client.address);
      expect(d.provider).to.equal(provider.address);
      expect(d.amount).to.equal(AMOUNT);
      expect(d.deliveryDeadline).to.equal(BigInt(deadline));
      expect(d.status).to.equal(S.Funded);
      expect(d.descriptionCid).to.equal(CID);
      expect(await escrow.dealCount()).to.equal(1n);
    });

    it("вимагає реєстрації обох сторін", async () => {
      const f = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + DAY;
      await expect(f.escrow.connect(f.stranger).createDeal(f.provider.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.escrow, "NotRegistered").withArgs(f.stranger.address);
      await expect(f.escrow.connect(f.client).createDeal(f.stranger.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.escrow, "NotRegistered").withArgs(f.stranger.address);
    });

    it("відхиляє угоду із самим собою, нульову суму та порожній CID", async () => {
      const f = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + DAY;
      await expect(f.escrow.connect(f.client).createDeal(f.client.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.escrow, "SelfDeal");
      await expect(f.escrow.connect(f.client).createDeal(f.provider.address, 0, deadline, CID))
        .to.be.revertedWithCustomError(f.escrow, "ZeroAmount");
      await expect(f.escrow.connect(f.client).createDeal(f.provider.address, AMOUNT, deadline, ethers.ZeroHash))
        .to.be.revertedWithCustomError(f.escrow, "EmptyCid");
    });

    it("межа дедлайну: рівно «зараз» — помилка, на секунду пізніше — дозволено", async () => {
      const f = await loadFixture(deployFixture);
      const t = (await time.latest()) + 100;
      await time.setNextBlockTimestamp(t);
      await expect(f.escrow.connect(f.client).createDeal(f.provider.address, AMOUNT, t, CID))
        .to.be.revertedWithCustomError(f.escrow, "InvalidDeadline");
      await time.setNextBlockTimestamp(t);
      await f.escrow.connect(f.client).createDeal(f.provider.address, AMOUNT, t + 1, CID);
      expect(await f.escrow.dealCount()).to.equal(1n);
    });

    it("відхиляє дедлайн далі ніж MAX_DURATION", async () => {
      const f = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + 400 * DAY;
      await expect(f.escrow.connect(f.client).createDeal(f.provider.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.escrow, "DeadlineTooFar");
    });

    it("відхиляє угоду, якщо токенів або дозволу недостатньо", async () => {
      const f = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + DAY;
      await expect(f.escrow.connect(f.provider).createDeal(f.client.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.token, "ERC20InsufficientAllowance");
      await f.token.connect(f.provider).approve(f.escrow.target, ethers.MaxUint256);
      await expect(f.escrow.connect(f.provider).createDeal(f.client.address, AMOUNT, deadline, CID))
        .to.be.revertedWithCustomError(f.token, "ERC20InsufficientBalance");
    });
  });

  describe("markDelivered", () => {
    it("виконавець здає роботу: статус, час, CID і подія", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.connect(f.provider).markDelivered(id, CID2))
        .to.emit(f.escrow, "DealDelivered").withArgs(id, CID2);
      const d = await f.escrow.getDeal(id);
      expect(d.status).to.equal(S.Delivered);
      expect(d.deliveryCid).to.equal(CID2);
      expect(d.deliveredAt).to.equal(BigInt(await time.latest()));
    });

    it("доступно лише виконавцю", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.connect(f.client).markDelivered(id, CID2)).to.be.revertedWithCustomError(f.escrow, "NotProvider");
      await expect(f.escrow.connect(f.stranger).markDelivered(id, CID2)).to.be.revertedWithCustomError(f.escrow, "NotProvider");
    });

    it("межа дедлайну: рівно у дедлайн — дозволено, на секунду пізніше — ні", async () => {
      const f = await loadFixture(deployFixture);
      const a = await createDeal(f);
      await time.setNextBlockTimestamp(a.deadline);
      await f.escrow.connect(f.provider).markDelivered(a.id, CID2);

      const b = await createDeal(f);
      await time.setNextBlockTimestamp(b.deadline + 1);
      await expect(f.escrow.connect(f.provider).markDelivered(b.id, CID2))
        .to.be.revertedWithCustomError(f.escrow, "DeadlinePassed");
    });

    it("відхиляє порожній CID, повторну здачу та неіснуючу угоду", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.connect(f.provider).markDelivered(id, ethers.ZeroHash))
        .to.be.revertedWithCustomError(f.escrow, "EmptyCid");
      await f.escrow.connect(f.provider).markDelivered(id, CID2);
      await expect(f.escrow.connect(f.provider).markDelivered(id, CID2))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(id, S.Delivered);
      await expect(f.escrow.connect(f.provider).markDelivered(99, CID2))
        .to.be.revertedWithCustomError(f.escrow, "DealNotFound").withArgs(99);
    });
  });

  describe("confirmDelivery", () => {
    it("зараховує оплату виконавцю та оновлює репутацію", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await deliver(f);
      await expect(f.escrow.connect(f.client).confirmDelivery(id))
        .to.emit(f.escrow, "DealReleased").withArgs(id, f.provider.address, AMOUNT);

      expect((await f.escrow.getDeal(id)).status).to.equal(S.Released);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(AMOUNT);
      const p = await f.registry.getProfile(f.provider.address);
      const c = await f.registry.getProfile(f.client.address);
      expect([p.completedDeals, p.score]).to.deep.equal([1n, 10n]);
      expect([c.completedDeals, c.score]).to.deep.equal([1n, 5n]);
    });

    it("доступно лише замовнику і лише після здачі", async () => {
      const f = await loadFixture(deployFixture);
      const funded = await createDeal(f);
      await expect(f.escrow.connect(f.client).confirmDelivery(funded.id))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(funded.id, S.Funded);

      await f.escrow.connect(f.provider).markDelivered(funded.id, CID2);
      await expect(f.escrow.connect(f.provider).confirmDelivery(funded.id))
        .to.be.revertedWithCustomError(f.escrow, "NotClient");
    });
  });

  describe("releaseAfterReview", () => {
    it("межа періоду перевірки: до кінця — помилка, через секунду — будь-хто може зарахувати оплату", async () => {
      const f = await loadFixture(deployFixture);
      const { id, deliveredAt } = await deliver(f);

      await time.setNextBlockTimestamp(deliveredAt + REVIEW);
      await expect(f.escrow.connect(f.stranger).releaseAfterReview(id))
        .to.be.revertedWithCustomError(f.escrow, "ReviewPeriodNotOver");

      await time.setNextBlockTimestamp(deliveredAt + REVIEW + 1);
      await expect(f.escrow.connect(f.stranger).releaseAfterReview(id))
        .to.emit(f.escrow, "DealReleased").withArgs(id, f.provider.address, AMOUNT);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(AMOUNT);
    });

    it("недоступно для угоди, яку ще не здано", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.releaseAfterReview(id))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(id, S.Funded);
    });
  });

  describe("refundExpired", () => {
    it("межа дедлайну: у дедлайн — помилка, після — кошти повертаються замовнику", async () => {
      const f = await loadFixture(deployFixture);
      const { id, deadline } = await createDeal(f);

      await time.setNextBlockTimestamp(deadline);
      await expect(f.escrow.connect(f.client).refundExpired(id))
        .to.be.revertedWithCustomError(f.escrow, "DeadlineNotPassed");

      await time.setNextBlockTimestamp(deadline + 1);
      await expect(f.escrow.connect(f.client).refundExpired(id))
        .to.emit(f.escrow, "DealRefunded").withArgs(id, f.client.address, AMOUNT);
      expect((await f.escrow.getDeal(id)).status).to.equal(S.Refunded);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(AMOUNT);
    });

    it("доступно лише замовнику і лише для угоди без здачі", async () => {
      const f = await loadFixture(deployFixture);
      const a = await createDeal(f);
      await time.increaseTo(a.deadline + 10);
      await expect(f.escrow.connect(f.provider).refundExpired(a.id)).to.be.revertedWithCustomError(f.escrow, "NotClient");

      const b = await deliver(f);
      await expect(f.escrow.connect(f.client).refundExpired(b.id))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(b.id, S.Delivered);
    });
  });

  describe("openDispute", () => {
    it("замовник відкриває спір після здачі, виконавець — під час роботи", async () => {
      const f = await loadFixture(deployFixture);
      const a = await deliver(f);
      await expect(f.escrow.connect(f.client).openDispute(a.id, CID3))
        .to.emit(f.escrow, "DisputeOpened").withArgs(a.id, f.client.address, CID3);
      const d = await f.escrow.getDeal(a.id);
      expect(d.status).to.equal(S.Disputed);
      expect(d.disputeOpenedAt).to.equal(BigInt(await time.latest()));

      const b = await createDeal(f);
      await expect(f.escrow.connect(f.provider).openDispute(b.id, CID3))
        .to.emit(f.escrow, "DisputeOpened").withArgs(b.id, f.provider.address, CID3);
    });

    it("доступно лише сторонам угоди", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.connect(f.stranger).openDispute(id, CID3)).to.be.revertedWithCustomError(f.escrow, "NotParty");
      await expect(f.escrow.connect(f.arbiter).openDispute(id, CID3)).to.be.revertedWithCustomError(f.escrow, "NotParty");
    });

    it("межа періоду перевірки: у останню секунду можна, після — ні", async () => {
      const f = await loadFixture(deployFixture);
      const a = await deliver(f);
      await time.setNextBlockTimestamp(a.deliveredAt + REVIEW);
      await f.escrow.connect(f.client).openDispute(a.id, CID3);

      const b = await deliver(f);
      await time.setNextBlockTimestamp(b.deliveredAt + REVIEW + 1);
      await expect(f.escrow.connect(f.client).openDispute(b.id, CID3))
        .to.be.revertedWithCustomError(f.escrow, "ReviewPeriodOver");
    });

    it("відхиляє порожній CID, неіснуючу угоду та завершені статуси", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.connect(f.client).openDispute(id, ethers.ZeroHash)).to.be.revertedWithCustomError(f.escrow, "EmptyCid");
      await expect(f.escrow.connect(f.client).openDispute(77, CID3)).to.be.revertedWithCustomError(f.escrow, "DealNotFound").withArgs(77);

      await f.escrow.connect(f.provider).markDelivered(id, CID2);
      await f.escrow.connect(f.client).confirmDelivery(id);
      await expect(f.escrow.connect(f.client).openDispute(id, CID3))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(id, S.Released);
    });
  });

  describe("resolveDispute", () => {
    it("арбітр віддає все виконавцю: виплата та репутація", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await dispute(f);
      await expect(f.escrow.connect(f.arbiter).resolveDispute(id, AMOUNT))
        .to.emit(f.escrow, "DisputeResolved").withArgs(id, f.arbiter.address, AMOUNT, 0);

      expect((await f.escrow.getDeal(id)).status).to.equal(S.Resolved);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(AMOUNT);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(0n);
      const p = await f.registry.getProfile(f.provider.address);
      const c = await f.registry.getProfile(f.client.address);
      expect([p.disputesWon, p.score]).to.deep.equal([1n, 5n]);
      expect([c.disputesLost, c.score]).to.deep.equal([1n, -15n]);
    });

    it("арбітр повертає все замовнику", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await dispute(f);
      await f.escrow.connect(f.arbiter).resolveDispute(id, 0);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(AMOUNT);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(0n);
      expect((await f.registry.getProfile(f.client.address)).disputesWon).to.equal(1n);
    });

    it("рівний розподіл — нічия, репутація не змінюється", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await dispute(f);
      await f.escrow.connect(f.arbiter).resolveDispute(id, AMOUNT / 2n);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(AMOUNT / 2n);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(AMOUNT / 2n);
      expect((await f.registry.getProfile(f.provider.address)).score).to.equal(0n);
      expect((await f.registry.getProfile(f.client.address)).score).to.equal(0n);
    });

    it("відмовляє не-арбітру та арбітру-учаснику угоди", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await dispute(f);
      await expect(f.escrow.connect(f.stranger).resolveDispute(id, 0)).to.be.revertedWithCustomError(f.escrow, "NotArbiter");
      await expect(f.escrow.connect(f.client).resolveDispute(id, 0)).to.be.revertedWithCustomError(f.escrow, "NotArbiter");


      await f.registry.grantRole(await f.registry.ARBITER_ROLE(), f.client.address);
      await expect(f.escrow.connect(f.client).resolveDispute(id, 0)).to.be.revertedWithCustomError(f.escrow, "ArbiterIsParty");
      await f.registry.grantRole(await f.registry.ARBITER_ROLE(), f.provider.address);
      await expect(f.escrow.connect(f.provider).resolveDispute(id, 0)).to.be.revertedWithCustomError(f.escrow, "ArbiterIsParty");
    });

    it("відхиляє суму більшу за депозит, неправильний статус і повторне рішення", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await dispute(f);
      await expect(f.escrow.connect(f.arbiter).resolveDispute(id, AMOUNT + 1n)).to.be.revertedWithCustomError(f.escrow, "InvalidSplit");

      const funded = await createDeal(f);
      await expect(f.escrow.connect(f.arbiter).resolveDispute(funded.id, 0))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(funded.id, S.Funded);

      await f.escrow.connect(f.arbiter).resolveDispute(id, 0);
      await expect(f.escrow.connect(f.arbiter).resolveDispute(id, 0))
        .to.be.revertedWithCustomError(f.escrow, "WrongStatus").withArgs(id, S.Resolved);
      await expect(f.escrow.connect(f.arbiter).resolveDispute(404, 0)).to.be.revertedWithCustomError(f.escrow, "DealNotFound");
    });
  });


  describe("resolveByTimeout", () => {
    it("межа таймауту: до кінця — помилка, після — розподіл 50/50 без зміни репутації", async () => {
      const f = await loadFixture(deployFixture);
      const { id, openedAt } = await dispute(f);

      await time.setNextBlockTimestamp(openedAt + TIMEOUT);
      await expect(f.escrow.connect(f.stranger).resolveByTimeout(id))
        .to.be.revertedWithCustomError(f.escrow, "ArbiterTimeoutNotReached");

      await time.setNextBlockTimestamp(openedAt + TIMEOUT + 1);
      await expect(f.escrow.connect(f.stranger).resolveByTimeout(id))
        .to.emit(f.escrow, "DisputeResolved").withArgs(id, ethers.ZeroAddress, AMOUNT / 2n, AMOUNT / 2n);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(AMOUNT / 2n);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(AMOUNT / 2n);
      expect((await f.registry.getProfile(f.client.address)).disputesLost).to.equal(0n);
    });

    it("непарна сума: зайва одиниця йде замовнику, жодна не губиться", async () => {
      const f = await loadFixture(deployFixture);
      const { id, openedAt } = await dispute(f, { amount: 101n });
      await time.setNextBlockTimestamp(openedAt + TIMEOUT + 1);
      await f.escrow.resolveByTimeout(id);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(50n);
      expect(await f.escrow.pendingWithdrawals(f.client.address)).to.equal(51n);
    });

    it("недоступно, якщо спору немає", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await expect(f.escrow.resolveByTimeout(id)).to.be.revertedWithCustomError(f.escrow, "WrongStatus");
    });
  });

  describe("withdraw", () => {
    it("отримувач сам забирає кошти; баланс обнуляється; подія", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await deliver(f);
      await f.escrow.connect(f.client).confirmDelivery(id);

      const tx = f.escrow.connect(f.provider).withdraw();
      await expect(tx).to.emit(f.escrow, "Withdrawn").withArgs(f.provider.address, AMOUNT);
      await expect(tx).to.changeTokenBalances(f.token, [f.escrow.target, f.provider.address], [-AMOUNT, AMOUNT]);
      expect(await f.escrow.pendingWithdrawals(f.provider.address)).to.equal(0n);
    });

    it("порожній або повторний виклик — помилка", async () => {
      const f = await loadFixture(deployFixture);
      await expect(f.escrow.connect(f.stranger).withdraw()).to.be.revertedWithCustomError(f.escrow, "NothingToWithdraw");

      const { id } = await deliver(f);
      await f.escrow.connect(f.client).confirmDelivery(id);
      await f.escrow.connect(f.provider).withdraw();
      await expect(f.escrow.connect(f.provider).withdraw()).to.be.revertedWithCustomError(f.escrow, "NothingToWithdraw");
    });

    it("замовник забирає повернений депозит після refundExpired", async () => {
      const f = await loadFixture(deployFixture);
      const { id, deadline } = await createDeal(f);
      await time.increaseTo(deadline + 1);
      await f.escrow.connect(f.client).refundExpired(id);
      await expect(f.escrow.connect(f.client).withdraw()).to.changeTokenBalance(f.token, f.client.address, AMOUNT);
    });

    it("повний сценарій: баланс ескроу = сума ще не забраних коштів", async () => {
      const f = await loadFixture(deployFixture);
      const a = await deliver(f);
      const b = await createDeal(f, { amount: AMOUNT * 2n });
      expect(await f.token.balanceOf(f.escrow.target)).to.equal(AMOUNT * 3n);

      await f.escrow.connect(f.client).confirmDelivery(a.id);
      await f.escrow.connect(f.provider).withdraw();
      expect(await f.token.balanceOf(f.escrow.target)).to.equal(AMOUNT * 2n);  

      await f.escrow.connect(f.provider).openDispute(b.id, CID3);
      await f.escrow.connect(f.arbiter).resolveDispute(b.id, AMOUNT);
      await f.escrow.connect(f.provider).withdraw();
      await f.escrow.connect(f.client).withdraw();
      expect(await f.token.balanceOf(f.escrow.target)).to.equal(0n);
    });
  });

  describe("аварійна зупинка", () => {
    it("pause/unpause доступні лише PAUSER_ROLE і генерують події", async () => {
      const { escrow, admin, stranger } = await loadFixture(deployFixture);
      const role = await escrow.PAUSER_ROLE();
      await expect(escrow.connect(stranger).pause())
        .to.be.revertedWithCustomError(escrow, "AccessControlUnauthorizedAccount").withArgs(stranger.address, role);
      await expect(escrow.connect(admin).pause()).to.emit(escrow, "Paused").withArgs(admin.address);
      expect(await escrow.paused()).to.equal(true);
      await expect(escrow.connect(stranger).unpause()).to.be.revertedWithCustomError(escrow, "AccessControlUnauthorizedAccount");
      await expect(escrow.connect(admin).unpause()).to.emit(escrow, "Unpaused").withArgs(admin.address);
    });

    it("на паузі всі функції, що змінюють стан, заблоковано", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await f.escrow.connect(f.admin).pause();
      const e = f.escrow;
      const deadline = (await time.latest()) + DAY;
      const calls = [
        () => e.connect(f.client).createDeal(f.provider.address, AMOUNT, deadline, CID),
        () => e.connect(f.provider).markDelivered(id, CID2),
        () => e.connect(f.client).confirmDelivery(id),
        () => e.connect(f.client).releaseAfterReview(id),
        () => e.connect(f.client).refundExpired(id),
        () => e.connect(f.client).openDispute(id, CID3),
        () => e.connect(f.arbiter).resolveDispute(id, 0),
        () => e.connect(f.client).resolveByTimeout(id),
        () => e.connect(f.client).withdraw(),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(e, "EnforcedPause");
    });

    it("після unpause робота відновлюється", async () => {
      const f = await loadFixture(deployFixture);
      const { id } = await createDeal(f);
      await f.escrow.connect(f.admin).pause();
      await f.escrow.connect(f.admin).unpause();
      await f.escrow.connect(f.provider).markDelivered(id, CID2);
      expect((await f.escrow.getDeal(id)).status).to.equal(S.Delivered);
    });
  });

  describe("функції читання", () => {
    it("getDeal для неіснуючої угоди — помилка", async () => {
      const { escrow } = await loadFixture(deployFixture);
      await expect(escrow.getDeal(1)).to.be.revertedWithCustomError(escrow, "DealNotFound").withArgs(1);
    });

    it("сторінки угод замовника/виконавця: offset, limit, межі", async () => {
      const f = await loadFixture(deployFixture);
      for (let i = 0; i < 3; i++) await createDeal(f);

      expect(await f.escrow.clientDealCount(f.client.address)).to.equal(3n);
      expect(await f.escrow.providerDealCount(f.provider.address)).to.equal(3n);

      const p1 = await f.escrow.getClientDeals(f.client.address, 0, 2);
      expect(p1.map((x) => x.id)).to.deep.equal([1n, 2n]);
      expect(p1[0].deal.provider).to.equal(f.provider.address);

      const p2 = await f.escrow.getClientDeals(f.client.address, 2, 10); 
      expect(p2.map((x) => x.id)).to.deep.equal([3n]);

      expect((await f.escrow.getProviderDeals(f.provider.address, 1, 1)).map((x) => x.id)).to.deep.equal([2n]);
      expect((await f.escrow.getClientDeals(f.client.address, 9, 5)).length).to.equal(0);
      expect((await f.escrow.getClientDeals(f.client.address, 0, 1000)).length).to.equal(3); 
    });

    it("getDealsPage повертає всі угоди з їхніми id", async () => {
      const f = await loadFixture(deployFixture);
      for (let i = 0; i < 3; i++) await createDeal(f);
      expect((await f.escrow.getDealsPage(0, 50)).map((x) => x.id)).to.deep.equal([1n, 2n, 3n]);
      expect((await f.escrow.getDealsPage(1, 1)).map((x) => x.id)).to.deep.equal([2n]);
      expect((await f.escrow.getDealsPage(2, 10)).map((x) => x.id)).to.deep.equal([3n]);
      expect((await f.escrow.getDealsPage(3, 10)).length).to.equal(0);
      expect((await f.escrow.getDealsPage(0, 9999)).length).to.equal(3);
    });
  });
});
