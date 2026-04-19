const { expect } = require("chai");
const { ethers }  = require("hardhat");

describe("SovereignAgent", function () {
  let contract, agent, contributor, other;
  const BUFFER = ethers.parseEther("1"); // 1 XTZ

  beforeEach(async function () {
    [agent, contributor, other] = await ethers.getSigners();

    const Factory = await ethers.getContractFactory("SovereignAgent");
    contract = await Factory.deploy(agent.address, BUFFER);
    await contract.waitForDeployment();

    // Seed treasury with 10 XTZ
    await agent.sendTransaction({
      to: await contract.getAddress(),
      value: ethers.parseEther("10"),
    });
  });

  // ── Deployment ─────────────────────────────────────────────────────────────

  it("sets agent and lifeSupportBuffer on deploy", async function () {
    expect(await contract.agent()).to.equal(agent.address);
    expect(await contract.lifeSupportBuffer()).to.equal(BUFFER);
  });

  it("accepts XTZ via receive()", async function () {
    const bal = await ethers.provider.getBalance(await contract.getAddress());
    expect(bal).to.equal(ethers.parseEther("10"));
  });

  it("rejects constructor with zero agent address", async function () {
    const Factory = await ethers.getContractFactory("SovereignAgent");
    await expect(
      Factory.deploy("0x0000000000000000000000000000000000000000", BUFFER)
    ).to.be.revertedWith("SovereignAgent: zero agent address");
  });

  it("accepts deposits via receive() after deployment", async function () {
    const balBefore = await ethers.provider.getBalance(await contract.getAddress());
    await agent.sendTransaction({
      to: await contract.getAddress(),
      value: ethers.parseEther("5"),
    });
    const balAfter = await ethers.provider.getBalance(await contract.getAddress());
    expect(balAfter - balBefore).to.equal(ethers.parseEther("5"));
  });

  // ── Life support ───────────────────────────────────────────────────────────

  it("calculates spendable = balance - buffer - escrowed", async function () {
    // 10 XTZ - 1 XTZ buffer = 9 XTZ spendable
    expect(await contract.spendableBalance()).to.equal(ethers.parseEther("9"));
  });

  it("setLifeSupportBuffer updates buffer", async function () {
    await contract.setLifeSupportBuffer(ethers.parseEther("3"));
    expect(await contract.lifeSupportBuffer()).to.equal(ethers.parseEther("3"));
    expect(await contract.spendableBalance()).to.equal(ethers.parseEther("7"));
  });

  it("rejects setLifeSupportBuffer from non-agent", async function () {
    await expect(
      contract.connect(other).setLifeSupportBuffer(0)
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  // ── Bounty posting ─────────────────────────────────────────────────────────

  it("posts a bounty and escrows the amount", async function () {
    await expect(contract.postBounty("repo#1", ethers.parseEther("2")))
      .to.emit(contract, "BountyPosted")
      .withArgs("repo#1", ethers.parseEther("2"));

    expect(await contract.bounties("repo#1")).to.equal(ethers.parseEther("2"));
    expect(await contract.totalEscrowed()).to.equal(ethers.parseEther("2"));
    // Spendable: 10 - 1 (buffer) - 2 (escrowed) = 7
    expect(await contract.spendableBalance()).to.equal(ethers.parseEther("7"));
  });

  it("rejects duplicate bounty", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("1"));
    await expect(
      contract.postBounty("repo#1", ethers.parseEther("1"))
    ).to.be.revertedWith("SovereignAgent: bounty already posted");
  });

  it("rejects bounty exceeding spendable balance", async function () {
    // 9 XTZ spendable
    await expect(
      contract.postBounty("repo#1", ethers.parseEther("10"))
    ).to.be.revertedWith("SovereignAgent: insufficient spendable balance");
  });

  it("rejects bounty from non-agent", async function () {
    await expect(
      contract.connect(other).postBounty("repo#1", ethers.parseEther("1"))
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  it("rejects zero-amount bounty", async function () {
    await expect(
      contract.postBounty("repo#1", 0)
    ).to.be.revertedWith("SovereignAgent: zero bounty amount");
  });

  it("posts bounty equal to entire spendable balance", async function () {
    // Spendable = 9 XTZ (10 - 1 buffer, 0 escrowed)
    await expect(contract.postBounty("repo#1", ethers.parseEther("9")))
      .to.emit(contract, "BountyPosted")
      .withArgs("repo#1", ethers.parseEther("9"));
    expect(await contract.totalEscrowed()).to.equal(ethers.parseEther("9"));
    expect(await contract.spendableBalance()).to.equal(0);
  });

  it("handles multiple concurrent bounties for different PRs", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("2"));
    await contract.postBounty("repo#2", ethers.parseEther("3"));
    expect(await contract.totalEscrowed()).to.equal(ethers.parseEther("5"));
    // Spendable: 10 - 1 (buffer) - 5 (escrowed) = 4
    expect(await contract.spendableBalance()).to.equal(ethers.parseEther("4"));
    // Release one and post another
    await contract.releaseBounty("repo#1", contributor.address);
    expect(await contract.totalEscrowed()).to.equal(ethers.parseEther("3"));
    await contract.postBounty("repo#3", ethers.parseEther("1"));
    expect(await contract.totalEscrowed()).to.equal(ethers.parseEther("4"));
  });

  it("rejects bounty on an already-paid PR id (post-release)", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("1"));
    await contract.releaseBounty("repo#1", contributor.address);
    // After release, bountyPaid[repo#1] is true, so the "already paid" check catches it
    await expect(
      contract.postBounty("repo#1", ethers.parseEther("1"))
    ).to.be.revertedWith("SovereignAgent: bounty already paid");
  });

  // ── Bounty release ─────────────────────────────────────────────────────────

  it("releases bounty and pays contributor", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("2"));

    const balBefore = await ethers.provider.getBalance(contributor.address);

    await expect(contract.releaseBounty("repo#1", contributor.address))
      .to.emit(contract, "BountyReleased")
      .withArgs("repo#1", contributor.address, ethers.parseEther("2"));

    const balAfter = await ethers.provider.getBalance(contributor.address);
    expect(balAfter - balBefore).to.equal(ethers.parseEther("2"));

    // State cleanup
    expect(await contract.bountyPaid("repo#1")).to.be.true;
    expect(await contract.bounties("repo#1")).to.equal(0);
    expect(await contract.totalEscrowed()).to.equal(0);
    expect(await contract.bountyClaimant("repo#1")).to.equal(contributor.address);
  });

  it("rejects double release", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("1"));
    await contract.releaseBounty("repo#1", contributor.address);

    await expect(
      contract.releaseBounty("repo#1", contributor.address)
    ).to.be.revertedWith("SovereignAgent: bounty already paid");
  });

  it("rejects release of non-existent bounty", async function () {
    await expect(
      contract.releaseBounty("repo#999", contributor.address)
    ).to.be.revertedWith("SovereignAgent: no bounty posted");
  });

  it("rejects releaseBounty to zero address", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("1"));
    await expect(
      contract.releaseBounty("repo#1", "0x0000000000000000000000000000000000000000")
    ).to.be.revertedWith("SovereignAgent: zero contributor address");
  });

  it("rejects releaseBounty from non-agent", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("1"));
    await expect(
      contract.connect(other).releaseBounty("repo#1", contributor.address)
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  it("releaseBounty cannot breach life-support buffer", async function () {
    // Deploy a fresh contract with exact funding
    const Factory2 = await ethers.getContractFactory("SovereignAgent");
    const contract2 = await Factory2.deploy(agent.address, BUFFER);
    await contract2.waitForDeployment();
    // Fund with exactly: buffer (1) + bounty (2) = 3 XTZ
    await agent.sendTransaction({
      to: await contract2.getAddress(),
      value: ethers.parseEther("3"),
    });
    await contract2.postBounty("repo#1", ethers.parseEther("2"));
    // Contract balance is now exactly lifeSupportBuffer + bountyAmount (3 XTZ).
    // Releasing would leave 1 XTZ, which == buffer. This should succeed.
    await contract2.releaseBounty("repo#1", contributor.address);
    expect(await contract2.bountyPaid("repo#1")).to.be.true;
  });

  it("records correct bountyClaimant after release", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("2"));
    await contract.releaseBounty("repo#1", other.address);
    expect(await contract.bountyClaimant("repo#1")).to.equal(other.address);
  });

  // ── investSurplus ──────────────────────────────────────────────────────────

  it("invests surplus to target", async function () {
    const target = other;
    const balBefore = await ethers.provider.getBalance(target.address);

    // Spendable = 9 XTZ (no bounties escrowed)
    await expect(contract.investSurplus(target.address))
      .to.emit(contract, "SurplusInvested");

    const balAfter = await ethers.provider.getBalance(target.address);
    expect(balAfter - balBefore).to.equal(ethers.parseEther("9"));

    // After investing, only buffer remains
    expect(await contract.treasuryBalance()).to.equal(BUFFER);
    expect(await contract.spendableBalance()).to.equal(0);
  });

  it("investSurplus respects escrowed bounties", async function () {
    await contract.postBounty("repo#1", ethers.parseEther("5"));
    // Spendable = 10 - 1 (buffer) - 5 (escrowed) = 4
    const target = other;
    const balBefore = await ethers.provider.getBalance(target.address);

    await contract.investSurplus(target.address);

    const balAfter = await ethers.provider.getBalance(target.address);
    expect(balAfter - balBefore).to.equal(ethers.parseEther("4"));

    // Contract retains buffer + escrowed = 6 XTZ
    expect(await contract.treasuryBalance()).to.equal(ethers.parseEther("6"));
    // Bounty is still releasable
    await contract.releaseBounty("repo#1", contributor.address);
  });

  it("rejects investSurplus when no surplus", async function () {
    // Escrow almost everything
    await contract.postBounty("repo#1", ethers.parseEther("9"));
    // Spendable = 10 - 1 - 9 = 0
    await expect(
      contract.investSurplus(other.address)
    ).to.be.revertedWith("SovereignAgent: no surplus to invest");
  });

  it("rejects investSurplus to zero address", async function () {
    await expect(
      contract.investSurplus("0x0000000000000000000000000000000000000000")
    ).to.be.revertedWith("SovereignAgent: zero target address");
  });

  it("rejects investSurplus from non-agent", async function () {
    await expect(
      contract.connect(other).investSurplus(other.address)
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  it("investSurplus sends exactly spendable (not treasury) amount", async function () {
    // Contract has 10 XTZ; post bounty so spendable != treasury
    await contract.postBounty("repo#1", ethers.parseEther("5"));
    // spendable = 10 - 1 - 5 = 4 XTZ; treasury = 10 XTZ
    const target = other;
    const balBefore = await ethers.provider.getBalance(target.address);
    await contract.investSurplus(target.address);
    const balAfter = await ethers.provider.getBalance(target.address);
    // Only spendable (4 XTZ) is invested, not full treasury (10 XTZ)
    expect(balAfter - balBefore).to.equal(ethers.parseEther("4"));
    // Buffer + escrowed remain in treasury
    expect(await contract.treasuryBalance()).to.equal(ethers.parseEther("6"));
  });

  it("multiple partial invests drain surplus incrementally", async function () {
    // Post 2 bounties totalling 4 XTZ: spendable = 10 - 1 - 4 = 5 XTZ
    await contract.postBounty("repo#1", ethers.parseEther("2"));
    await contract.postBounty("repo#2", ethers.parseEther("2"));
    const target = other;
    const balBefore = await ethers.provider.getBalance(target.address);
    await contract.investSurplus(target.address);
    const balAfter = await ethers.provider.getBalance(target.address);
    expect(balAfter - balBefore).to.equal(ethers.parseEther("5"));
    // After invest, spendable is 0
    expect(await contract.spendableBalance()).to.equal(0);
    // But both bounties remain intact
    await contract.releaseBounty("repo#1", contributor.address);
    await contract.releaseBounty("repo#2", contributor.address);
    expect(await contract.bountyPaid("repo#1")).to.be.true;
    expect(await contract.bountyPaid("repo#2")).to.be.true;
  });

  // ── Agent rotation ─────────────────────────────────────────────────────────

  it("setAgent transfers agent role", async function () {
    await contract.setAgent(other.address);
    expect(await contract.agent()).to.equal(other.address);
    // Old agent can no longer operate
    await expect(
      contract.postBounty("repo#1", ethers.parseEther("1"))
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  it("rejects setAgent to zero address", async function () {
    await expect(
      contract.setAgent("0x0000000000000000000000000000000000000000")
    ).to.be.revertedWith("SovereignAgent: zero agent address");
  });

  it("rejects setAgent from non-agent", async function () {
    await expect(
      contract.connect(other).setAgent(other.address)
    ).to.be.revertedWith("SovereignAgent: caller is not the agent");
  });

  // ── View helpers ───────────────────────────────────────────────────────────

  it("treasuryBalance returns full contract balance", async function () {
    expect(await contract.treasuryBalance()).to.equal(ethers.parseEther("10"));
    await agent.sendTransaction({
      to: await contract.getAddress(),
      value: ethers.parseEther("5"),
    });
    expect(await contract.treasuryBalance()).to.equal(ethers.parseEther("15"));
  });

  it("spendableBalance is zero when balance equals buffer + escrowed", async function () {
    // Escrow all spendable: buffer 1 + escrowed 9 = 10 XTZ total
    await contract.postBounty("repo#1", ethers.parseEther("9"));
    expect(await contract.spendableBalance()).to.equal(0);
  });

  it("spendableBalance is zero when balance is below buffer", async function () {
    const Factory2 = await ethers.getContractFactory("SovereignAgent");
    const contract2 = await Factory2.deploy(agent.address, ethers.parseEther("5"));
    await contract2.waitForDeployment();
    // Fund with only 3 XTZ (below 5 XTZ buffer)
    await agent.sendTransaction({
      to: await contract2.getAddress(),
      value: ethers.parseEther("3"),
    });
    expect(await contract2.spendableBalance()).to.equal(0);
  });
});
