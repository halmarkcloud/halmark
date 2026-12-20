// Local chain only: deploys a mock USDG and the three contracts, wires them, writes ../deploy-31337.json.
//   npx hardhat node   (terminal 1)
//   npx hardhat run scripts/deploy-local.cjs --network localhost
const { ethers, network } = require("hardhat");
const fs = require("fs"), path = require("path");
(async () => {
  const [owner, aggregator, arbiter, treasury] = await ethers.getSigners();
  const usdg = await (await ethers.getContractFactory("MockUSDG")).deploy(); await usdg.waitForDeployment();
  const book = await (await ethers.getContractFactory("EpochBook")).deploy(owner.address, aggregator.address); await book.waitForDeployment();
  const reg = await (await ethers.getContractFactory("ProviderRegistry")).deploy(await usdg.getAddress(), 500n * 10n ** 6n, owner.address); await reg.waitForDeployment();
  const ver = await (await ethers.getContractFactory("Verdicts")).deploy(await usdg.getAddress(), await reg.getAddress(), await book.getAddress(), owner.address, aggregator.address, arbiter.address, treasury.address); await ver.waitForDeployment();
  await (await reg.setVerdicts(await ver.getAddress())).wait();
  const out = { chainId: Number(network.config.chainId || 31337), epochBook: await book.getAddress(), providerRegistry: await reg.getAddress(), verdicts: await ver.getAddress(),
    usdg: await usdg.getAddress(), minStake: (500n * 10n ** 6n).toString(), deployBlock: 0, owner: owner.address, aggregator: aggregator.address, arbiter: arbiter.address, treasury: treasury.address };
  fs.writeFileSync(path.join(__dirname, "..", "deploy-31337.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
