import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { rejects } from "node:assert/strict";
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
    await program.methods.disputeJob().accounts({ jobEscrow: pda, poster: poster.publicKey, config: configPda }).signers([poster]).rpc();
    return pda;
  }

  it("pauses new funding, resolves an existing dispute and safely resumes", async () => {
    const openDispute = await disputedJob("pause-existing", 0.1);
    const seed = createHash("sha256").update("pause-new").digest();
    const [jobEscrow] = PublicKey.findProgramAddressSync(
      [Buffer.from("job"), poster.publicKey.toBuffer(), seed], program.programId);
    const accounts = { jobEscrow, poster: poster.publicKey };
    const admin = { config: configPda, authority: authority.publicKey };
    const cap = (limit: anchor.BN) => program.methods.updatePlatform(null, null, null, null, limit)
      .accounts(admin).rpc();
    const fund = () => program.methods.initializeJob(Array.from(seed), new anchor.BN(100_000_000), new anchor.BN(3600), null)
      .accounts({ ...accounts, config: configPda, systemProgram: SystemProgram.programId }).signers([poster]).rpc();
    await cap(new anchor.BN(1));
    try {
      await rejects(fund(), /BudgetTooHigh/);
      expect(await provider.connection.getAccountInfo(jobEscrow)).to.equal(null);
      const before = await provider.connection.getBalance(poster.publicKey);
      const locked = await provider.connection.getBalance(openDispute);
      await program.methods.resolveDispute(false).accounts({ ...admin, jobEscrow: openDispute,
        poster: poster.publicKey, worker: worker.publicKey, treasury: treasury.publicKey }).rpc();
      expect(await provider.connection.getBalance(poster.publicKey) - before).to.equal(locked);
      expect(await provider.connection.getAccountInfo(openDispute)).to.equal(null);
    } finally {
      await cap(CAP);
    }
    await fund();
    await program.methods.cancelJob().accounts(accounts).signers([poster]).rpc();
    expect(await provider.connection.getAccountInfo(jobEscrow)).to.equal(null);
  });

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

  it("honors the funded fee after a change and returns all remaining funds when refunded", async () => {
    const roles = { config: configPda, poster: poster.publicKey, worker: worker.publicKey,
      treasury: treasury.publicKey, authority: authority.publicKey };
    const paid = await disputedJob("fee-snapshot", 0.1);
    const setFee = (bps: number) => program.methods.updatePlatform(bps, null, null, null, null)
      .accounts({ config: configPda, authority: authority.publicKey }).rpc();
    await setFee(2500);
    try {
      const before = await provider.connection.getBalance(treasury.publicKey);
      await program.methods.resolveDispute(true).accounts({ ...roles, jobEscrow: paid }).rpc();
      expect(await provider.connection.getBalance(treasury.publicKey) - before).to.equal(15_000_000);
      const refund = await disputedJob("refund-all", 0.1);
      const locked = await provider.connection.getBalance(refund);
      const balance = await provider.connection.getBalance(poster.publicKey);
      await program.methods.resolveDispute(false).accounts({ ...roles, jobEscrow: refund }).rpc();
      expect(await provider.connection.getBalance(poster.publicKey) - balance).to.equal(locked);
      expect(await provider.connection.getAccountInfo(refund)).to.equal(null);
    } finally {
      await setFee(1500);
    }
  });

  it("requires consent from the actual incoming admin and keeps the server signer separate", async () => {
    const change = (incoming: PublicKey) => program.methods.updatePlatform(null, null, incoming, null, null)
      .accounts({ config: configPda, authority: authority.publicKey });
    const signer = (pubkey: PublicKey) => ({ pubkey, isSigner: true, isWritable: false });
    await rejects(change(stranger.publicKey).rpc(), /MissingNewAuthoritySignature/);
    await rejects(change(stranger.publicKey).remainingAccounts([signer(worker.publicKey)])
      .signers([worker]).rpc(), /MissingNewAuthoritySignature/);
    await rejects(change(attestor.publicKey).remainingAccounts([signer(attestor.publicKey)])
      .signers([attestor]).rpc(), /InvalidPlatformKeys/);
    await rejects(program.methods.updatePlatform(null, PublicKey.default, null, null, null)
      .accounts({ config: configPda, authority: authority.publicKey }).rpc(), /InvalidPlatformKeys/);
    await change(stranger.publicKey).remainingAccounts([signer(stranger.publicKey)]).signers([stranger]).rpc();
    expect((await program.account.platformConfig.fetch(configPda)).authority.equals(stranger.publicKey)).to.equal(true);
    await program.methods.updatePlatform(null, null, authority.publicKey, null, null)
      .accounts({ config: configPda, authority: stranger.publicKey })
      .remainingAccounts([signer(authority.publicKey)]).signers([stranger]).rpc();
    expect((await program.account.platformConfig.fetch(configPda)).authority.equals(authority.publicKey)).to.equal(true);
  });

  it("rejects unusable direct hires before locking funds", async () => {
    const seed = createHash("sha256").update("direct").digest();
    const [jobEscrow] = PublicKey.findProgramAddressSync([Buffer.from("job"), poster.publicKey.toBuffer(), seed], program.programId);
    for (const direct of [poster.publicKey, PublicKey.default]) {
      await rejects(program.methods.initializeJob(Array.from(seed), new anchor.BN(2_000_000), new anchor.BN(3600), direct)
        .accounts({ config: configPda, jobEscrow, poster: poster.publicKey, systemProgram: SystemProgram.programId })
        .signers([poster]).rpc(), direct.equals(poster.publicKey) ? /SelfHireNotAllowed/ : /DirectHireMismatch/);
      expect(await provider.connection.getAccountInfo(jobEscrow)).to.equal(null);
    }
  });

  // These fixtures are loaded at genesis only by scripts/test-sbf.sh.
  if (process.env.LOCAL_FIXTURE_POSTER && process.env.ANCHOR_PROVIDER_URL === "http://127.0.0.1:19127") {
    const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.LOCAL_FIXTURE_POSTER, "utf8"))));
    async function fixture(label: string) {
      const seed = createHash("sha256").update(label).digest();
      const [jobEscrow] = PublicKey.findProgramAddressSync([Buffer.from("job"), owner.publicKey.toBuffer(), seed], program.programId);
      const { worker } = await program.account.jobEscrow.fetch(jobEscrow);
      return { jobEscrow, poster: owner.publicKey, worker, config: configPda, treasury: treasury.publicKey };
    }

    it("previews cap, split and handoff locally without sending admin transactions", async () => {
      const preview = (...args: string[]) => execFileSync(process.execPath, [
        "scripts/admin.mjs", ...args, "--cluster", "localnet", "--rpc", process.env.ANCHOR_PROVIDER_URL!,
        "--authority", process.env.ANCHOR_WALLET!, "--program", program.programId.toBase58(),
      ], { encoding: "utf8" });
      expect(preview("set-cap", "0.000000001")).to.include("Dry run");
      expect(preview("handoff", process.env.LOCAL_FIXTURE_POSTER!)).to.include("must co-sign");
      expect(preview("split-dispute", "test-job-expire", "0.29", "--poster", poster.publicKey.toBase58()))
        .to.include("0.29% minus");
      expect(preview("expire-dispute", "late-dispute", "--poster", owner.publicKey.toBase58()))
        .to.include("refund all");
    });

    it("after review expires, rejects late revisions and disputes and pays without a poster signature", async () => {
      const accounts = await fixture("late-review");
      await rejects(program.methods.requestRevision().accounts(accounts).signers([owner]).rpc(), /ReviewWindowClosed/);
      await rejects(program.methods.disputeJob().accounts(accounts).signers([owner]).rpc(), /ReviewWindowClosed/);
      const balances = () => Promise.all([accounts.poster, accounts.worker, accounts.treasury]
        .map(key => provider.connection.getBalance(key)));
      const before = await balances();
      await program.methods.acceptAndRelease().accounts(accounts).rpc();
      expect((await balances()).map((v, i) => v - before[i])).to.deep.equal([3_000_000, 85_000_000, 15_000_000]);
      expect(await provider.connection.getAccountInfo(accounts.jobEscrow)).to.equal(null);
    });

    it("after 14 days, bars both late rulings and lets anyone return every lamport to the poster", async () => {
      const accounts = { ...await fixture("late-dispute"), authority: authority.publicKey };
      await rejects(program.methods.resolveDispute(true).accounts(accounts).rpc(), /DisputeWindowClosed/);
      await rejects(program.methods.resolveDisputeSplit(6000).accounts(accounts).rpc(), /DisputeWindowClosed/);
      const before = await provider.connection.getBalance(accounts.poster);
      await program.methods.expireDispute()
        .accounts({ jobEscrow: accounts.jobEscrow, poster: accounts.poster, caller: stranger.publicKey }).signers([stranger]).rpc();
      expect(await provider.connection.getBalance(accounts.poster) - before).to.equal(103_000_000);
      expect(await provider.connection.getAccountInfo(accounts.jobEscrow)).to.equal(null);
    });
  }
});
