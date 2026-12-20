const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { StandardMerkleTree } = require("@openzeppelin/merkle-tree");

const U = (n) => BigInt(n) * 10n ** 6n;            // USDG has 6 decimals
const MODEL = ethers.id("moonshotai/kimi-k3");
const later = async (s) => { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); };
const now = async () => (await ethers.provider.getBlock("latest")).timestamp;

async function setup() {
  const [owner, agg, arbiter, treasury, prov, h1, h2, h3, stranger] = await ethers.getSigners();
  const usdg = await (await ethers.getContractFactory("MockUSDG")).deploy();
  const book = await (await ethers.getContractFactory("EpochBook")).deploy(owner.address, agg.address);
  const reg = await (await ethers.getContractFactory("ProviderRegistry")).deploy(await usdg.getAddress(), U(500), owner.address);
  const ver = await (await ethers.getContractFactory("Verdicts")).deploy(await usdg.getAddress(), await reg.getAddress(), await book.getAddress(), owner.address, agg.address, arbiter.address, treasury.address);
  await reg.setVerdicts(await ver.getAddress());
  await usdg.mint(prov.address, U(10_000));
  await usdg.connect(prov).approve(await reg.getAddress(), U(10_000));
  return { owner, agg, arbiter, treasury, prov, h1, h2, h3, stranger, usdg, book, reg, ver };
}
async function openEpoch(c) {
  const reveal = (await now()) + 7 * 86400;
  await c.book.connect(c.agg).openEpoch(ethers.id("probe-set-json"), reveal);
  return { id: 1, reveal };
}

describe("EpochBook", () => {
  it("only the aggregator opens; the hash is locked and the set is revealed only after the epoch", async () => {
    const c = await setup();
    await expect(c.book.connect(c.stranger).openEpoch(ethers.id("x"), (await now()) + 100)).to.be.revertedWithCustomError(c.book, "OnlyAggregator");
    await expect(c.book.connect(c.agg).openEpoch(ethers.ZeroHash, (await now()) + 100)).to.be.revertedWithCustomError(c.book, "BadInput");
    const { reveal } = await openEpoch(c);
    const e = await c.book.epoch(1);
    expect(e.probeSetHash).to.equal(ethers.id("probe-set-json"));
    expect(e.revealAfter).to.equal(reveal);
    expect(e.seed).to.not.equal(ethers.ZeroHash);
    await expect(c.book.connect(c.agg).revealProbeSet(1, "https://x/probes.json")).to.be.revertedWithCustomError(c.book, "TooEarly");
    await later(7 * 86400 + 1);
    await expect(c.book.connect(c.agg).revealProbeSet(1, "https://x/probes.json")).to.emit(c.book, "ProbeSetRevealed");
    await expect(c.book.connect(c.agg).revealProbeSet(1, "again")).to.be.revertedWithCustomError(c.book, "AlreadyRevealed");
    await expect(c.book.epoch(2)).to.be.revertedWithCustomError(c.book, "UnknownEpoch");
  });
});

describe("ProviderRegistry", () => {
  it("stake, top up, exit after 7 days", async () => {
    const c = await setup();
    await expect(c.reg.connect(c.prov).register(MODEL, "deepinfra/fp8", U(499))).to.be.revertedWithCustomError(c.reg, "StakeTooLow");
    await expect(c.reg.connect(c.prov).register(MODEL, "deepinfra/fp8", U(500))).to.emit(c.reg, "Registered");
    await expect(c.reg.connect(c.prov).register(MODEL, "deepinfra/fp8", U(500))).to.be.revertedWithCustomError(c.reg, "AlreadyRegistered");
    await c.reg.connect(c.prov).topUp(MODEL, U(100));
    expect((await c.reg.listing(c.prov.address, MODEL)).stake).to.equal(U(600));
    expect(await c.reg.isRegistered(c.prov.address, MODEL)).to.equal(true);
    await expect(c.reg.connect(c.prov).withdraw(MODEL)).to.be.revertedWithCustomError(c.reg, "ExitNotRequested");
    await c.reg.connect(c.prov).requestExit(MODEL);
    expect(await c.reg.isRegistered(c.prov.address, MODEL)).to.equal(false);
    await expect(c.reg.connect(c.prov).withdraw(MODEL)).to.be.revertedWithCustomError(c.reg, "ExitNotReady");
    await later(7 * 86400);
    const before = await c.usdg.balanceOf(c.prov.address);
    await c.reg.connect(c.prov).withdraw(MODEL);
    expect((await c.usdg.balanceOf(c.prov.address)) - before).to.equal(U(600));
    await expect(c.reg.connect(c.stranger).slash(c.prov.address, MODEL, 2000)).to.be.revertedWithCustomError(c.reg, "OnlyVerdicts");
  });
});

describe("Verdicts", () => {
  async function flagged(c) {
    await openEpoch(c);
    await c.reg.connect(c.prov).register(MODEL, "deepinfra/fp8", U(1000));
    await expect(c.ver.connect(c.agg).postResult(1, c.prov.address, MODEL, ethers.id("root"), 150, 3, -5000, true)).to.be.revertedWithCustomError(c.ver, "NotEnoughEvidence");
    await expect(c.ver.connect(c.agg).postResult(1, c.prov.address, MODEL, ethers.id("root"), 240, 3, -42000, true))
      .to.emit(c.ver, "ResultPosted").withArgs(1, 1, c.prov.address, MODEL, ethers.id("root"), 240, 3, -42000, true, true);
    return 1;
  }

  it("a match is recorded and only once per epoch; unknown epochs and strangers are refused", async () => {
    const c = await setup();
    await openEpoch(c);
    await c.reg.connect(c.prov).register(MODEL, "deepinfra/fp8", U(500));
    await expect(c.ver.connect(c.stranger).postResult(1, c.prov.address, MODEL, ethers.id("r"), 240, 0, 100, false)).to.be.revertedWithCustomError(c.ver, "OnlyAggregator");
    await expect(c.ver.connect(c.agg).postResult(9, c.prov.address, MODEL, ethers.id("r"), 240, 0, 100, false)).to.be.revertedWithCustomError(c.ver, "UnknownEpoch");
    await c.ver.connect(c.agg).postResult(1, c.prov.address, MODEL, ethers.id("r"), 240, 0, 100, false);
    expect((await c.reg.badge(c.prov.address, MODEL)).status).to.equal(1);
    await expect(c.ver.connect(c.agg).postResult(1, c.prov.address, MODEL, ethers.id("r"), 240, 0, 100, false)).to.be.revertedWithCustomError(c.ver, "AlreadyPosted");
    // an unregistered endpoint is posted for the record only
    await c.ver.connect(c.agg).postResult(1, c.stranger.address, MODEL, ethers.id("r2"), 240, 4, -99000, true);
    expect((await c.ver.result(2)).registered).to.equal(false);
    await expect(c.ver.slash(2)).to.be.revertedWithCustomError(c.ver, "NotRegistered");
  });

  it("flag → 24h window → anyone slashes 20%; half to hunters, half to treasury; hunters claim by Merkle proof", async () => {
    const c = await setup();
    const id = await flagged(c);
    expect((await c.reg.badge(c.prov.address, MODEL)).status).to.equal(2);
    await expect(c.reg.connect(c.prov).requestExit(MODEL)).to.be.revertedWithCustomError(c.reg, "UnderReview");
    await expect(c.ver.slash(id)).to.be.revertedWithCustomError(c.ver, "WindowOpen");
    await later(86400 + 1);
    await expect(c.ver.connect(c.stranger).slash(id)).to.emit(c.ver, "SlashExecuted").withArgs(id, U(200), U(100), U(100));
    expect(await c.usdg.balanceOf(c.treasury.address)).to.equal(U(100));
    expect(await c.ver.hunterPool(1)).to.equal(U(100));
    expect((await c.reg.listing(c.prov.address, MODEL)).stake).to.equal(U(800));
    expect((await c.reg.badge(c.prov.address, MODEL)).status).to.equal(3);
    await expect(c.ver.slash(id)).to.be.revertedWithCustomError(c.ver, "WrongState");

    const tree = StandardMerkleTree.of([[c.h1.address, U(60).toString()], [c.h2.address, U(40).toString()]], ["address", "uint256"]);
    await expect(c.ver.connect(c.stranger).setHunterRoot(1, tree.root)).to.be.revertedWithCustomError(c.ver, "OnlyAggregator");
    await c.ver.connect(c.agg).setHunterRoot(1, tree.root);
    const proofOf = (addr) => { for (const [i, v] of tree.entries()) if (v[0] === addr) return [v[1], tree.getProof(i)]; };
    const [a1, p1] = proofOf(c.h1.address);
    await expect(c.ver.connect(c.h1).claim(1, a1, p1)).to.emit(c.ver, "Claimed").withArgs(1, c.h1.address, U(60));
    await expect(c.ver.connect(c.h1).claim(1, a1, p1)).to.be.revertedWithCustomError(c.ver, "NothingToClaim");
    await expect(c.ver.connect(c.h3).claim(1, a1, p1)).to.be.revertedWithCustomError(c.ver, "BadProof");
    const [a2, p2] = proofOf(c.h2.address);
    await c.ver.connect(c.h2).claim(1, a2, p2);
    expect(await c.usdg.balanceOf(c.h1.address)).to.equal(U(60));
    expect(await c.ver.hunterPaid(1)).to.equal(U(100));
  });

  it("a root that promises more than the pool cannot drain it", async () => {
    const c = await setup();
    const id = await flagged(c); await later(86400 + 1); await c.ver.slash(id);
    const tree = StandardMerkleTree.of([[c.h1.address, U(150).toString()], [c.h2.address, "1"]], ["address", "uint256"]);
    await c.ver.connect(c.agg).setHunterRoot(1, tree.root);
    const [i] = [...tree.entries()].find(([, v]) => v[0] === c.h1.address);
    await expect(c.ver.connect(c.h1).claim(1, U(150), tree.getProof(i))).to.be.revertedWithCustomError(c.ver, "PoolExceeded");
  });

  it("dispute: only the provider, only within 24h; upheld clears the flag, rejected allows the slash", async () => {
    const c = await setup();
    const id = await flagged(c);
    await expect(c.ver.connect(c.stranger).dispute(id, "ipfs://x")).to.be.revertedWithCustomError(c.ver, "OnlyProvider");
    await c.ver.connect(c.prov).dispute(id, "ipfs://evidence");
    await expect(c.ver.slash(id)).to.be.revertedWithCustomError(c.ver, "WrongState");
    await expect(c.ver.connect(c.stranger).resolve(id, true)).to.be.revertedWithCustomError(c.ver, "OnlyArbiter");
    await c.ver.connect(c.arbiter).resolve(id, true);
    expect((await c.ver.result(id)).state).to.equal(2);
    expect((await c.reg.badge(c.prov.address, MODEL)).status).to.equal(1);
    await expect(c.ver.slash(id)).to.be.revertedWithCustomError(c.ver, "WrongState");

    const c2 = await setup();
    const id2 = await flagged(c2);
    await c2.ver.connect(c2.prov).dispute(id2, "ipfs://evidence");
    await c2.ver.connect(c2.arbiter).resolve(id2, false);
    await expect(c2.ver.slash(id2)).to.emit(c2.ver, "SlashExecuted");

    const c3 = await setup();
    const id3 = await flagged(c3); await later(86400 + 1);
    await expect(c3.ver.connect(c3.prov).dispute(id3, "late")).to.be.revertedWithCustomError(c3.ver, "WindowClosed");
  });
});
