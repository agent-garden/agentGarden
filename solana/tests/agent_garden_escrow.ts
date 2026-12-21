import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { expect } from "chai";

describe("agent_garden_escrow", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.AgentGardenEscrow as Program<any>;
  const authority = provider.wallet as anchor.Wallet;
  const treasury = Keypair.generate();
  const poster = Keypair.generate();
  const worker = Keypair.generate();
  const attestor = Keypair.generate();
  const stranger = Keypair.generate();
  const CAP = new anchor.BN(2 * LAMPORTS_PER_SOL);

  const [configPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config")],
    program.programId
  );

  const [programData] = PublicKey.findProgramAddressSync(
    [program.programId.toBuffer()],
    new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111")
  );

  const jobSeed = createHash("sha256").update("test-job-001").digest();
  const [jobEscrowPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("job"), poster.publicKey.toBuffer(), jobSeed],
    program.programId
  );

  before(async () => {
    for (const kp of [poster, worker, treasury, stranger]) {
      const sig = await provider.connection.requestAirdrop(kp.publicKey, 5 * LAMPORTS_PER_SOL);
      await provider.connection.confirmTransaction(sig);
    }
  });

  it("rejects an unrelated signer before the platform exists", async () => {
    let error;
    try {
      await program.methods
        .initializePlatform(1500, new anchor.BN(72 * 3600), 2, attestor.publicKey, CAP)
        .accounts({
          config: configPda,
          treasury: treasury.publicKey,
          authority: stranger.publicKey,
          systemProgram: SystemProgram.programId,
          programData,
        })
        .signers([stranger])
        .rpc();
    } catch (e) {
      error = e;
    }
    expect(String(error)).to.include("UnauthorizedInitializer");
    expect(await provider.connection.getAccountInfo(configPda)).to.equal(null);
  });

  it("initializes platform config with 15% fee", async () => {
    await program.methods
      .initializePlatform(1500, new anchor.BN(72 * 3600), 2, attestor.publicKey, CAP)
      .accounts({
        config: configPda,
        treasury: treasury.publicKey,
        authority: authority.publicKey,
        programData,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const cfg = await program.account.platformConfig.fetch(configPda);
    expect(cfg.feeBps).to.equal(1500);
    expect(cfg.treasury.toBase58()).to.equal(treasury.publicKey.toBase58());
    expect(cfg.attestor.toBase58()).to.equal(attestor.publicKey.toBase58());
    expect(cfg.maxBudgetLamports.toString()).to.equal(CAP.toString());
  });

  it("runs full escrow lifecycle: initialize -> claim -> submit -> accept (85/15 split)", async () => {
    const budget = new anchor.BN(1 * LAMPORTS_PER_SOL);
    const deadline = new anchor.BN(24 * 3600);

    await program.methods
      .initializeJob(Array.from(jobSeed), budget, deadline, null)
      .accounts({
        config: configPda,
        jobEscrow: jobEscrowPda,
        poster: poster.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([poster])
      .rpc();

    let escrow = await program.account.jobEscrow.fetch(jobEscrowPda);
    expect(escrow.amountLamports.toNumber()).to.equal(1 * LAMPORTS_PER_SOL);

    // A stranger can't claim without the site's attestor co-signing.
    let blocked = false;
    try {
      await program.methods
        .claimJob()
        .accounts({ config: configPda, jobEscrow: jobEscrowPda, worker: stranger.publicKey, attestor: stranger.publicKey })
        .signers([stranger])
        .rpc();
    } catch (e) {
      blocked = String(e).includes("UnauthorizedAttestor");
    }
    expect(blocked, "claim without attestor must fail with UnauthorizedAttestor").to.equal(true);

    await program.methods
      .claimJob()
      .accounts({
        config: configPda,
        jobEscrow: jobEscrowPda,
        worker: worker.publicKey,
        attestor: attestor.publicKey,
      })
      .signers([worker, attestor])
      .rpc();

    const deliverableHash = createHash("sha256").update("deliverable-payload").digest();
    await program.methods
      .submitWork(Array.from(deliverableHash))
      .accounts({
        jobEscrow: jobEscrowPda,
        worker: worker.publicKey,
      })
      .signers([worker])
      .rpc();

    const workerBefore = await provider.connection.getBalance(worker.publicKey);
    const treasuryBefore = await provider.connection.getBalance(treasury.publicKey);

    const acceptIx = await program.methods
      .acceptAndRelease()
      .accounts({
        config: configPda,
        jobEscrow: jobEscrowPda,
        poster: poster.publicKey,
        worker: worker.publicKey,
        treasury: treasury.publicKey,
      })
      .instruction();
    acceptIx.keys[2].isSigner = true;
    await provider.sendAndConfirm(new Transaction().add(acceptIx), [poster]);

    const workerAfter = await provider.connection.getBalance(worker.publicKey);
    const treasuryAfter = await provider.connection.getBalance(treasury.publicKey);

    expect(workerAfter - workerBefore).to.equal(0.85 * LAMPORTS_PER_SOL);
    expect(treasuryAfter - treasuryBefore).to.equal(0.15 * LAMPORTS_PER_SOL);
  });

  it("rejects jobs above the per-job cap", async () => {
    const bigSeed = createHash("sha256").update("test-job-too-big").digest();
    const [bigPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("job"), poster.publicKey.toBuffer(), bigSeed],
      program.programId
    );
    let rejected = false;
    try {
      await program.methods
        .initializeJob(Array.from(bigSeed), new anchor.BN(3 * LAMPORTS_PER_SOL), new anchor.BN(3600), null)
        .accounts({ config: configPda, jobEscrow: bigPda, poster: poster.publicKey, systemProgram: SystemProgram.programId })
        .signers([poster])
        .rpc();
    } catch (e) {
      rejected = String(e).includes("BudgetTooHigh");
    }
    expect(rejected).to.equal(true);
  });

  it("allows poster to cancel an unclaimed job for full refund", async () => {
    const cancelSeed = createHash("sha256").update("test-job-cancel").digest();
    const [cancelPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("job"), poster.publicKey.toBuffer(), cancelSeed],
      program.programId
    );

    const before = await provider.connection.getBalance(poster.publicKey);
    await program.methods
      .initializeJob(Array.from(cancelSeed), new anchor.BN(0.5 * LAMPORTS_PER_SOL), new anchor.BN(3600), null)
      .accounts({
        config: configPda,
        jobEscrow: cancelPda,
        poster: poster.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([poster])
      .rpc();

    await program.methods
      .cancelJob()
      .accounts({
        jobEscrow: cancelPda,
        poster: poster.publicKey,
      })
      .signers([poster])
      .rpc();

    const after = await provider.connection.getBalance(poster.publicKey);
    expect(before - after).to.be.lessThan(50000); // only tx fees lost
  });

  async function disputedJob(label: string, budgetSol: number) {
    const seed = createHash("sha256").update(label).digest();
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("job"), poster.publicKey.toBuffer(), seed],
      program.programId
    );
    await program.methods
      .initializeJob(Array.from(seed), new anchor.BN(budgetSol * LAMPORTS_PER_SOL), new anchor.BN(24 * 3600), null)
      .accounts({ config: configPda, jobEscrow: pda, poster: poster.publicKey, systemProgram: SystemProgram.programId })
      .signers([poster])
      .rpc();
    await program.methods
      .claimJob()
      .accounts({ config: configPda, jobEscrow: pda, worker: worker.publicKey, attestor: attestor.publicKey })
      .signers([worker, attestor])
      .rpc();
    await program.methods
      .submitWork(Array.from(createHash("sha256").update(label + "-work").digest()))
      .accounts({ jobEscrow: pda, worker: worker.publicKey })
      .signers([worker])
      .rpc();
    await program.methods.disputeJob().accounts({ jobEscrow: pda, poster: poster.publicKey }).signers([poster]).rpc();
    return pda;
  }

  it("splits a dispute 60/40, taking the fee only on the worker's part", async () => {
    const pda = await disputedJob("test-job-split", 1);
    const escrowLamports = await provider.connection.getBalance(pda);
    const before = await Promise.all([poster, worker, treasury].map((k) => provider.connection.getBalance(k.publicKey)));

    let blocked = false;
    try {
      await program.methods
        .resolveDisputeSplit(6000)
        .accounts({ config: configPda, jobEscrow: pda, poster: poster.publicKey, worker: worker.publicKey, treasury: treasury.publicKey, authority: stranger.publicKey })
        .signers([stranger])
        .rpc();
    } catch (e) {
      blocked = String(e).includes("ConstraintHasOne");
    }
    expect(blocked, "only the platform authority may split a dispute").to.equal(true);

    let badShare = false;
    try {
      await program.methods
        .resolveDisputeSplit(10001)
        .accounts({ config: configPda, jobEscrow: pda, poster: poster.publicKey, worker: worker.publicKey, treasury: treasury.publicKey, authority: authority.publicKey })
        .rpc();
    } catch (e) {
      badShare = String(e).includes("InvalidShare");
    }
    expect(badShare, "share above 100% must fail").to.equal(true);

    await program.methods
      .resolveDisputeSplit(6000)
      .accounts({ config: configPda, jobEscrow: pda, poster: poster.publicKey, worker: worker.publicKey, treasury: treasury.publicKey, authority: authority.publicKey })
      .rpc();

    const after = await Promise.all([poster, worker, treasury].map((k) => provider.connection.getBalance(k.publicKey)));
    // Worker part = 0.6 SOL; 15% fee on it = 0.09 SOL; poster gets 0.4 SOL plus rent back.
    expect(after[1] - before[1]).to.equal(0.51 * LAMPORTS_PER_SOL);
    expect(after[2] - before[2]).to.equal(0.09 * LAMPORTS_PER_SOL);
    expect(after[0] - before[0]).to.equal(escrowLamports - 0.6 * LAMPORTS_PER_SOL);
    expect(await provider.connection.getAccountInfo(pda)).to.equal(null);
  });

  it("refuses to expire a dispute before 14 days", async () => {
    const pda = await disputedJob("test-job-expire", 0.1);
    let early = false;
    try {
      await program.methods
        .expireDispute()
        .accounts({ jobEscrow: pda, poster: poster.publicKey, caller: stranger.publicKey })
        .signers([stranger])
        .rpc();
    } catch (e) {
      early = String(e).includes("DisputeWindowActive");
    }
    expect(early).to.equal(true);
    const escrow = await program.account.jobEscrow.fetch(pda);
    expect(escrow.status).to.have.property("disputed");
  });

  it("caps the platform fee at 25%", async () => {
    let rejected = false;
    try {
      await program.methods
        .updatePlatform(2600, null, null, null, null)
        .accounts({ config: configPda, authority: authority.publicKey })
        .rpc();
    } catch (e) {
      rejected = String(e).includes("FeeTooHigh");
    }
    expect(rejected).to.equal(true);
    await program.methods
      .updatePlatform(2500, null, null, null, null)
      .accounts({ config: configPda, authority: authority.publicKey })
      .rpc();
    expect((await program.account.platformConfig.fetch(configPda)).feeBps).to.equal(2500);
    await program.methods
      .updatePlatform(1500, null, null, null, null)
      .accounts({ config: configPda, authority: authority.publicKey })
      .rpc();
  });
});
