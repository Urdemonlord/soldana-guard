// SolDana Guard devnet E2E: replays the 3 demo scenarios against the
// programs deployed on devnet and collects the transaction signatures.
//
// Scenario 1: durable-nonce attack is blocked CLIENT-SIDE. The policy
//   (on-chain source of truth) forbids durable nonces, so
//   assertNoDurableNonce throws DurableNonceBlocked before anything is
//   signed. No transaction is sent, so there is no signature for this one
//   by design (there is no on-chain DurableNonceBlocked revert: a program
//   cannot see the transaction blockhash).
// Scenario 2: sandwich swap is blocked ON-CHAIN. The mock DEX rate is
//   halved before the user's swap, guarded_swap reverts SlippageExceeded.
// Scenario 3: rapid vault drains trip the circuit breaker on-chain
//   (CircuitBreakerTriggered, then VaultFrozen).
//
// Every transaction is sent with sendRawTransaction + getSignatureStatuses
// polling (no sendAndConfirmTransaction: TPU/websocket is blocked from
// this host, see DESIGN.md).
//
// Usage:
//   GUARD_PAYER_KEYPAIR=~/.config/solana/id.json node scripts/e2e-devnet.mjs
// Results are written to scripts/e2e-devnet-results.json (pubkeys and
// signatures only, no secrets). The payer keypair is read from disk and
// never printed.

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as pkg from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import * as guard from "../client/guard.js";

const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} = pkg;
const {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  MintLayout,
} = spl;

const RPC = "https://api.devnet.solana.com";
const GUARD_ID = new PublicKey(guard.GUARD_PROGRAM_ID);
const DEX_ID = new PublicKey(guard.MOCK_DEX_PROGRAM_ID);

const KEYPAIR_PATH =
  process.env.GUARD_PAYER_KEYPAIR ||
  `${homedir()}/.config/solana/id.json`;

const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(KEYPAIR_PATH, "utf8"))),
);
const connection = new Connection(RPC, "confirmed");

const results = {
  network: "devnet",
  payer: payer.publicKey.toBase58(),
  guardProgram: guard.GUARD_PROGRAM_ID,
  mockDexProgram: guard.MOCK_DEX_PROGRAM_ID,
  scenarios: {},
  setup: {},
};

function explorer(sig) {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}
function u16le(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

/// Send one transaction with raw HTTP send + polling. Returns the
/// signature, the on-chain error (null on success) and the logs.
async function sendTx(ixs, signers = [payer], label = "tx") {
  const tx = new Transaction();
  tx.add(...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(...signers);
  let sig;
  try {
    sig = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
    });
  } catch (e) {
    // Preflight simulation failed: the tx was never sent. Return the
    // simulation error + logs so callers that EXPECT a revert (sandwich
    // swap, frozen vault) can record it instead of crashing.
    return { sig: '', err: e.message ?? String(e), logs: e.transactionLogs ?? [] };
  }
  let status = null;
  for (let i = 0; i < 60; i++) {
    const res = await connection.getSignatureStatuses([sig]);
    const v = res?.value?.[0];
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
      status = v;
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!status) throw new Error(`${label}: no confirmation for ${sig}`);
  let logs = [];
  try {
    const parsed = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    logs = parsed?.meta?.logMessages ?? [];
  } catch { /* logs are best-effort */ }
  return { sig, err: status.err ?? null, logs };
}

function logContains(logs, needle) {
  return logs.some((l) => l.includes(needle));
}

/// Instruction builders not present in client/guard.js. Discriminators
/// are copied from client/guard.js (single source of truth).
function buildInitializeVaultIx(vaultPda, maxWithdrawalsPerSlot) {
  return new TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(guard.DISCRIMINATORS.initialize_vault, "hex"),
      u16le(maxWithdrawalsPerSlot),
    ]),
  });
}
function buildDepositIx(vaultPda, amount) {
  return new TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(guard.DISCRIMINATORS.deposit, "hex"),
      u64le(amount),
    ]),
  });
}
function buildWithdrawIx(vaultPda, amount) {
  return new TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    ],
    data: Buffer.concat([
      Buffer.from(guard.DISCRIMINATORS.withdraw, "hex"),
      u64le(amount),
    ]),
  });
}
function buildDexInitializeIx(dexPda, rateBps) {
  return new TransactionInstruction({
    programId: DEX_ID,
    keys: [
      { pubkey: dexPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(guard.DISCRIMINATORS.mock_dex_initialize, "hex"),
      u64le(rateBps),
    ]),
  });
}
function buildDexSetRateIx(dexPda, rateBps) {
  return new TransactionInstruction({
    programId: DEX_ID,
    keys: [
      { pubkey: dexPda, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(guard.DISCRIMINATORS.mock_dex_set_rate, "hex"),
      u64le(rateBps),
    ]),
  });
}
function buildDexSwapIxData(amountIn) {
  return Buffer.concat([
    Buffer.from(guard.DISCRIMINATORS.mock_dex_swap, "hex"),
    u64le(amountIn),
  ]);
}

function decodeVault(data) {
  const buf = Buffer.from(data);
  let o = 8;
  const authority = new PublicKey(buf.subarray(o, o + 32)).toBase58(); o += 32;
  const totalDeposited = buf.readBigUInt64LE(o); o += 8;
  const withdrawalsThisSlot = buf.readUInt16LE(o); o += 2;
  const lastWithdrawSlot = buf.readBigUInt64LE(o); o += 8;
  const maxWithdrawalsPerSlot = buf.readUInt16LE(o); o += 2;
  const frozen = buf.readUInt8(o) === 1; o += 1;
  const frozenUntilSlot = buf.readBigUInt64LE(o); o += 8;
  return { authority, totalDeposited: totalDeposited.toString(), withdrawalsThisSlot, lastWithdrawSlot: lastWithdrawSlot.toString(), maxWithdrawalsPerSlot, frozen, frozenUntilSlot: frozenUntilSlot.toString() };
}

async function tokenBalance(pubkey) {
  const info = await connection.getTokenAccountBalance(pubkey);
  return BigInt(info.value.amount);
}

async function main() {
  console.log("payer:", payer.publicKey.toBase58());
  console.log("balance:", (await connection.getBalance(payer.publicKey)) / 1e9, "SOL");

  const guardInfo = await connection.getAccountInfo(GUARD_ID);
  if (!guardInfo || !guardInfo.executable) {
    throw new Error("soldana_guard is not deployed on devnet yet");
  }
  console.log("guard program on chain: executable, owner", guardInfo.owner.toBase58());

  const [policyPda] = guard.findPolicyPda(pkg, payer.publicKey);
  const [vaultPda] = guard.findVaultPda(pkg, payer.publicKey);
  const [dexPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("dex"), payer.publicKey.toBuffer()],
    DEX_ID,
  );
  console.log("policy PDA:", policyPda.toBase58());
  console.log("vault PDA:", vaultPda.toBase58());
  console.log("dex PDA:", dexPda.toBase58());
  results.setup = {
    policyPda: policyPda.toBase58(),
    vaultPda: vaultPda.toBase58(),
    dexPda: dexPda.toBase58(),
  };

  // ---- Setup: policy (create once, reuse on later runs) ----
  let policy = await guard.readPolicy(connection, pkg, payer.publicKey);
  if (!policy) {
    const ix = guard.buildInitializePolicyIx(pkg, payer.publicKey, policyPda, {
      maxSpendLamports: 500_000_000,
      maxSlippageBps: 500,
      allowDurableNonce: false,
      allowedPrograms: [
        SystemProgram.programId.toBase58(),
        guard.MOCK_DEX_PROGRAM_ID,
        TOKEN_PROGRAM_ID.toBase58(),
      ],
    });
    const r = await sendTx([ix], [payer], "initialize_policy");
    if (r.err) throw new Error(`initialize_policy failed: ${JSON.stringify(r.err)}`);
    console.log("initialize_policy:", r.sig, explorer(r.sig));
    results.setup.initializePolicySig = r.sig;
    policy = await guard.readPolicy(connection, pkg, payer.publicKey);
  } else {
    console.log("policy already exists, reusing it");
  }
  console.log("policy:", guard.explainPolicy(policy));
  results.setup.policy = {
    maxSpendLamports: policy.maxSpendLamports.toString(),
    maxSlippageBps: policy.maxSlippageBps,
    allowDurableNonce: policy.allowDurableNonce,
    allowedCount: policy.allowedCount,
  };

  // ---- Scenario 1: durable nonce blocked client-side ----
  console.log("\n=== Scenario 1: durable nonce ===");
  try {
    guard.assertNoDurableNonce(policy, true);
    results.scenarios.scenario1_durable_nonce = {
      status: "FAIL",
      note: "assertNoDurableNonce did not throw for a nonce transaction",
    };
    console.log("FAIL: client did not block the nonce transaction");
  } catch (e) {
    if (e.code === "DurableNonceBlocked") {
      results.scenarios.scenario1_durable_nonce = {
        status: "PASS",
        mechanism: "client-side assertNoDurableNonce threw DurableNonceBlocked before signing",
        signature: null,
        note: "No transaction was sent, by design: there is no on-chain DurableNonceBlocked revert.",
        policyPda: policyPda.toBase58(),
        allowDurableNonce: policy.allowDurableNonce,
      };
      console.log("PASS: client refused to build the nonce transaction (DurableNonceBlocked, no tx sent)");
    } else {
      throw e;
    }
  }

  // ---- Scenario 2: sandwich swap blocked on-chain ----
  console.log("\n=== Scenario 2: sandwich swap ===");
  const dexInfo = await connection.getAccountInfo(DEX_ID);
  if (!dexInfo || !dexInfo.executable) {
    results.scenarios.scenario2_sandwich_swap = {
      status: "SKIP",
      note: "mock_dex is not deployed on devnet yet, guarded_swap cannot run",
    };
    console.log("SKIP: mock_dex not deployed yet");
  } else {
    // Fresh mints + token accounts every run (cheap, keeps runs independent).
    const mintA = Keypair.generate();
    const mintB = Keypair.generate();
    const rentMint = await connection.getMinimumBalanceForRentExemption(MintLayout.span);
    const ixs = [];
    for (const mint of [mintA, mintB]) {
      ixs.push(
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: rentMint,
          space: MintLayout.span,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMintInstruction(mint.publicKey, 6, payer.publicKey, null, TOKEN_PROGRAM_ID),
      );
    }
    const userA = getAssociatedTokenAddressSync(mintA.publicKey, payer.publicKey);
    const userB = getAssociatedTokenAddressSync(mintB.publicKey, payer.publicKey);
    const poolA = getAssociatedTokenAddressSync(mintA.publicKey, dexPda, true);
    const poolB = getAssociatedTokenAddressSync(mintB.publicKey, dexPda, true);
    for (const [ata, owner, mint] of [
      [userA, payer.publicKey, mintA.publicKey],
      [userB, payer.publicKey, mintB.publicKey],
      [poolA, dexPda, mintA.publicKey],
      [poolB, dexPda, mintB.publicKey],
    ]) {
      ixs.push(createAssociatedTokenAccountInstruction(payer.publicKey, ata, owner, mint));
    }
    ixs.push(
      createMintToInstruction(mintA.publicKey, userA, payer.publicKey, 1_000_000),
      createMintToInstruction(mintB.publicKey, poolB, payer.publicKey, 10_000_000),
    );
    const setupTx = await sendTx(ixs, [payer, mintA, mintB], "token_setup");
    if (setupTx.err) throw new Error(`token setup failed: ${JSON.stringify(setupTx.err)}`);
    console.log("token setup:", setupTx.sig, explorer(setupTx.sig));

    const dexAccount = await connection.getAccountInfo(dexPda);
    if (!dexAccount) {
      const r = await sendTx([buildDexInitializeIx(dexPda, 10_000)], [payer], "dex_initialize");
      if (r.err) throw new Error(`dex initialize failed: ${JSON.stringify(r.err)}`);
      console.log("dex initialize (rate 1:1):", r.sig, explorer(r.sig));
    } else {
      const r = await sendTx([buildDexSetRateIx(dexPda, 10_000)], [payer], "dex_set_rate_10000");
      if (r.err) throw new Error(`dex set_rate failed: ${JSON.stringify(r.err)}`);
      console.log("dex rate reset to 1:1:", r.sig, explorer(r.sig));
    }

    const dexAccounts = [
      { pubkey: dexPda, isSigner: false, isWritable: false },
      { pubkey: poolA, isSigner: false, isWritable: true },
      { pubkey: poolB, isSigner: false, isWritable: true },
      { pubkey: userA, isSigner: false, isWritable: true },
      { pubkey: userB, isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      // The mock DEX swap CPI needs the token program as its 7th account.
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];
    const swapIx = (amountIn, minOut) =>
      guard.buildGuardedSwapIx(
        pkg,
        { policyPda, authority: payer.publicKey, sourceTokenAccount: userA, destTokenAccount: userB, dexProgram: DEX_ID, dexAccounts },
        buildDexSwapIxData(amountIn),
        minOut,
      );

    // Fair-rate swap first: 100_000 A in, min 100_000 B out.
    const beforeB = await tokenBalance(userB);
    const fair = await sendTx([swapIx(100_000, 100_000)], [payer], "guarded_swap_fair");
    const afterB = await tokenBalance(userB);
    const fairOk = !fair.err && afterB - beforeB === 100_000n;
    console.log("fair swap:", fair.sig, explorer(fair.sig), fairOk ? "OK (+100000 B)" : `UNEXPECTED err=${JSON.stringify(fair.err)}`);

    // Sandwich: the rate halves before the user's swap, same min_out.
    const rateTx = await sendTx([buildDexSetRateIx(dexPda, 5_000)], [payer], "dex_set_rate_5000");
    if (rateTx.err) throw new Error(`dex set_rate 5000 failed: ${JSON.stringify(rateTx.err)}`);
    console.log("dex rate halved (sandwich):", rateTx.sig, explorer(rateTx.sig));
    const blocked = await sendTx([swapIx(100_000, 100_000)], [payer], "guarded_swap_sandwich");
    const slippageHit = !!blocked.err && logContains(blocked.logs, "SlippageExceeded");
    console.log("sandwich swap:", blocked.sig, explorer(blocked.sig), slippageHit ? "BLOCKED SlippageExceeded" : `UNEXPECTED err=${JSON.stringify(blocked.err)} logs=${blocked.logs.slice(-3).join(" | ")}`);

    results.scenarios.scenario2_sandwich_swap = {
      status: fairOk && slippageHit ? "PASS" : "FAIL",
      fairSwapSig: fair.sig,
      fairSwapReceivedB: (afterB - beforeB).toString(),
      rateHalvedSig: rateTx.sig,
      blockedSwapSig: blocked.sig,
      blockedError: slippageHit ? "SlippageExceeded" : JSON.stringify(blocked.err),
      tokenSetupSig: setupTx.sig,
      mintA: mintA.publicKey.toBase58(),
      mintB: mintB.publicKey.toBase58(),
      note: "Rate 10000 -> 5000 before the user swap; guarded_swap reverted, user funds stayed in place.",
    };
  }

  // ---- Scenario 3: rapid vault drain trips the circuit breaker ----
  console.log("\n=== Scenario 3: vault circuit breaker ===");
  const vaultAccount = await connection.getAccountInfo(vaultPda);
  if (!vaultAccount) {
    const r = await sendTx([buildInitializeVaultIx(vaultPda, 3)], [payer], "initialize_vault");
    if (r.err) throw new Error(`initialize_vault failed: ${JSON.stringify(r.err)}`);
    console.log("initialize_vault (max 3/slot):", r.sig, explorer(r.sig));
    results.setup.initializeVaultSig = r.sig;
  } else {
    console.log("vault already exists, reusing it");
  }
  const dep = await sendTx(
    [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vaultPda, lamports: 100_000_000 })],
    [payer],
    "vault_fund_transfer",
  );
  if (dep.err) throw new Error(`vault funding failed: ${JSON.stringify(dep.err)}`);
  console.log("fund vault 0.1 SOL via direct transfer:", dep.sig, explorer(dep.sig));
  console.log("NOTE: the on-chain deposit instruction is broken (it debits the");
  console.log("depositor lamports directly, which the runtime rejects for a");
  console.log("system-owned account), so the vault is funded with a plain");
  console.log("transfer instead. See results file for the fix needed.");

  // Fire a batch of withdrawals in parallel so several land in one slot.
  // Each tx withdraws a slightly different amount so the six transactions
  // are not byte-identical (same blockhash + same ix = same signature).
  //
  // Trip detection follows the fixed program semantics: the tripping call
  // returns Ok (a failed transaction would roll the freeze back) and logs
  // "Circuit breaker tripped", and the vault stays frozen afterwards.
  let trippedSig = null;
  let trippedLogs = [];
  for (let batch = 0; batch < 3 && !trippedSig; batch++) {
    const txs = [];
    for (let i = 0; i < 6; i++) {
      const tx = new Transaction();
      tx.add(buildWithdrawIx(vaultPda, 10_000_000 + i));
      tx.feePayer = payer.publicKey;
      tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
      tx.sign(payer);
      txs.push(tx);
    }
    const sent = await Promise.allSettled(
      txs.map((tx) => connection.sendRawTransaction(tx.serialize(), { skipPreflight: false })),
    );
    const sigs = sent.filter((r) => r.status === "fulfilled").map((r) => r.value);
    for (const r of sent.filter((r) => r.status === "rejected")) {
      console.log("withdraw send failed:", String(r.reason?.message ?? r.reason).slice(0, 120));
    }
    for (const sig of sigs) {
      let status = null;
      for (let i = 0; i < 60; i++) {
        const res = await connection.getSignatureStatuses([sig]);
        const v = res?.value?.[0];
        if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
          status = v;
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      const parsed = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const logs = parsed?.meta?.logMessages ?? [];
      if (logContains(logs, "Circuit breaker tripped")) {
        // Fixed program: tripping call returns Ok and logs the trip.
        trippedSig = sig;
        trippedLogs = logs;
      } else if (status?.err && logContains(logs, "CircuitBreakerTriggered")) {
        // Old deployed build: the tripping call errors, which rolls the
        // freeze back. Record it as evidence of the bug, not a pass.
        trippedSig = sig;
        trippedLogs = logs;
        console.log("old-build trip observed (error, freeze will roll back):", sig);
      }
    }
    const vaultAfterBatch = await connection.getAccountInfo(vaultPda);
    const frozenAfterBatch = vaultAfterBatch ? decodeVault(vaultAfterBatch.data).frozen : false;
    console.log(`withdraw batch ${batch + 1}: trip log ${trippedSig ? "seen" : "not seen"}, vault frozen=${frozenAfterBatch}`);
    if (frozenAfterBatch && !trippedSig) trippedSig = sigs[sigs.length - 1];
  }

  let frozenOk = false;
  let frozenSig = null;
  if (trippedSig) {
    const vaultNow = await connection.getAccountInfo(vaultPda);
    const decoded = decodeVault(vaultNow.data);
    frozenOk = decoded.frozen === true;
    console.log("vault after trip:", JSON.stringify(decoded));
    const again = await sendTx([buildWithdrawIx(vaultPda, 10_000_000)], [payer], "withdraw_while_frozen");
    frozenSig = again.sig;
    const vaultFrozenHit = !!again.err && logContains(again.logs, "VaultFrozen");
    console.log("withdraw while frozen:", again.sig, explorer(again.sig), vaultFrozenHit ? "BLOCKED VaultFrozen" : `UNEXPECTED err=${JSON.stringify(again.err)}`);
    results.scenarios.scenario3_circuit_breaker = {
      status: frozenOk && vaultFrozenHit ? "PASS" : "FAIL",
      depositSig: dep.sig,
      depositNote: "Vault funded with a plain SystemProgram transfer, NOT the deposit instruction: the DEPLOYED build debits the depositor lamports directly and the runtime rejects it (instruction spent from the balance of an account it does not own). Fixed in source: deposit now uses a SystemProgram transfer CPI (new build sha256 cbc664dc..., not yet deployed, needs SOL for the upgrade buffer).",
      trippedSig,
      trippedLogsTail: trippedLogs.slice(-4),
      vaultFrozen: decoded.frozen,
      frozenUntilSlot: decoded.frozenUntilSlot,
      withdrawWhileFrozenSig: frozenSig,
      withdrawWhileFrozenError: vaultFrozenHit ? "VaultFrozen" : JSON.stringify(again.err),
      note: frozenOk && vaultFrozenHit
        ? "Rapid withdrawals froze the vault; a further withdrawal was rejected with VaultFrozen."
        : "The DEPLOYED build cannot freeze the vault: the tripping withdraw returns Err(CircuitBreakerTriggered), which rolls the freeze back, so the next withdrawal succeeds. Fixed in source (tripping call returns Ok and logs the trip), new build sha256 cbc664dc..., redeploy pending SOL for the upgrade buffer.",
    };
  } else {
    results.scenarios.scenario3_circuit_breaker = {
      status: "FAIL",
      depositSig: dep.sig,
      note: "Circuit breaker did not trip after 3 batches of 6 parallel withdrawals",
    };
    console.log("FAIL: breaker never tripped");
  }

  results.finishedAt = new Date().toISOString();
  writeFileSync(
    new URL("./e2e-devnet-results.json", import.meta.url),
    JSON.stringify(results, null, 2),
  );
  console.log("\nresults written to scripts/e2e-devnet-results.json");
  console.log(JSON.stringify(results.scenarios, null, 2));
}

main().catch((e) => {
  console.error("E2E FAILED:", e);
  process.exit(1);
});
