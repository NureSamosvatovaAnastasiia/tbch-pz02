const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, network, run } = hre;

const EXPLORERS = { sepolia: "https://sepolia.etherscan.io" };
const PUBLIC_RPC = { sepolia: "https://ethereum-sepolia-rpc.publicnode.com", localhost: "http://127.0.0.1:8545" };

async function main() {
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("Немає акаунта для розгортання: задайте DEPLOYER_PRIVATE_KEY у .env");

  const reviewPeriod = BigInt(process.env.REVIEW_PERIOD_SECONDS || 3 * 24 * 3600);
  const arbiterTimeout = BigInt(process.env.ARBITER_TIMEOUT_SECONDS || 14 * 24 * 3600);
  const arbiter = process.env.ARBITER_ADDRESS || deployer.address;

  console.log(`Мережа: ${network.name}`);
  console.log(`Розгортає: ${deployer.address}`);
  console.log(`Баланс: ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} ETH`);
  console.log(`Період перевірки: ${reviewPeriod} с, таймаут арбітра: ${arbiterTimeout} с, арбітр: ${arbiter}\n`);

  const token = await (await ethers.getContractFactory("EscrowToken")).deploy(deployer.address);
  await token.waitForDeployment();
  console.log(`EscrowToken : ${token.target}`);

  const registry = await (await ethers.getContractFactory("UserRegistry")).deploy(deployer.address);
  await registry.waitForDeployment();
  console.log(`UserRegistry: ${registry.target}`);

  const escrow = await (await ethers.getContractFactory("EscrowDeals")).deploy(
    token.target, registry.target, deployer.address, reviewPeriod, arbiterTimeout
  );
  await escrow.waitForDeployment();
  console.log(`EscrowDeals : ${escrow.target}`);

  await (await registry.grantRole(await registry.ESCROW_ROLE(), escrow.target)).wait();
  await (await registry.grantRole(await registry.ARBITER_ROLE(), arbiter)).wait();
  console.log("Ролі ESCROW_ROLE та ARBITER_ROLE призначено");

  const info = await ethers.provider.getNetwork();
  const deployment = {
    network: network.name,
    chainId: Number(info.chainId),
    deployer: deployer.address,
    arbiter,
    reviewPeriod: reviewPeriod.toString(),
    arbiterTimeout: arbiterTimeout.toString(),
    token: token.target,
    registry: registry.target,
    escrow: escrow.target,
    deployBlock: await ethers.provider.getBlockNumber(),
  };

  if (network.name !== "hardhat") {
    fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, "..", "deployments", `${network.name}.json`), JSON.stringify(deployment, null, 2));

    const frontendConfig = {
      chainId: deployment.chainId,
      chainName: network.name === "sepolia" ? "Sepolia" : "Hardhat Local",
      rpcUrl: PUBLIC_RPC[network.name] || "",
      explorer: EXPLORERS[network.name] || "",
      token: deployment.token,
      registry: deployment.registry,
      escrow: deployment.escrow,
    };
    fs.writeFileSync(
      path.join(__dirname, "..", "frontend", "config.js"),
      `window.APP_CONFIG = ${JSON.stringify(frontendConfig, null, 2)};\n`
    );
    console.log(`\nЗаписано deployments/${network.name}.json та frontend/config.js`);
  }

  
  if (network.name === "sepolia" && process.env.ETHERSCAN_API_KEY) {
    console.log("\nЧекаємо кілька підтверджень перед верифікацією…");
    await escrow.deploymentTransaction().wait(5);
    const jobs = [
      [token.target, [deployer.address]],
      [registry.target, [deployer.address]],
      [escrow.target, [token.target, registry.target, deployer.address, reviewPeriod.toString(), arbiterTimeout.toString()]],
    ];
    for (const [address, constructorArguments] of jobs) {
      try {
        await run("verify:verify", { address, constructorArguments });
        console.log(`Верифіковано: ${EXPLORERS.sepolia}/address/${address}#code`);
      } catch (e) {
        console.log(`Верифікація ${address}: ${e.message}`);
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
