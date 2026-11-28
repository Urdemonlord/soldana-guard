// SolDana Guard demo page logic. Fresh code written for the demo page,
// using only @solana/web3.js from CDN. No repo files are imported.
// Sends with sendRawTransaction + polling (no websocket confirm), the
// same pattern the E2E script uses, because websocket confirm is
// unreliable from restricted networks.

const W = solanaWeb3;
// RPC endpoint: ?rpc= overrides (local capture uses the node proxy on
// 127.0.0.1:8322 because Chromium here cannot reach devnet directly).
const RPC = new URLSearchParams(location.search).get("rpc") || "https://api.devnet.solana.com";
const GUARD_ID = new W.PublicKey("5XeayPhkQW1QyG2siahkV6zhYArxsx2uEhxJu5vjEy3S");
const DEX_ID = new W.PublicKey("G2UsVQWBhPXbR8T8n6QqbWeCuySR8vGA7UM7T2yd7R7D");
const TOKEN_PROGRAM_ID = new W.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new W.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const RENT_SYSVAR = new W.PublicKey("SysvarRent111111111111111111111111111111111");

const DISC = {
  initialize_policy: "09ba56e181a2e738",
  guarded_swap: "a3e710113cf9dbd6",
  initialize_vault: "30bfa32c47813fa4",
  deposit: "f223c68952e1f2b6",
  withdraw: "b712469c946da122",
  dex_initialize: "afaf6d1f0d989bed",
  dex_set_rate: "633aaaeea0784a0b",
  dex_swap: "f8c69e91e17587c8",
};

const connection = new W.Connection(RPC, "confirmed");
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function log(msg) {
  const el = $("log");
  el.textContent += msg + "\n";
  el.scrollTop = el.scrollHeight;
  console.log("[guard-demo]", msg);
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function u64le(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}
function u32le(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function u16le(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}
function concat(...arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
const te = new TextEncoder();

function findPda(seeds, programId) {
  return W.PublicKey.findProgramAddressSync(seeds, programId)[0];
}
function policyPda(owner) { return findPda([te.encode("policy"), owner.toBuffer()], GUARD_ID); }
function vaultPda(authority) { return findPda([te.encode("vault"), authority.toBuffer()], GUARD_ID); }
function dexPda(authority) { return findPda([te.encode("dex"), authority.toBuffer()], DEX_ID); }
function ataAddress(owner, mint, allowOwnerOffCurve = false) {
  return findPda([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID);
}

function decodePolicy(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const owner = new W.PublicKey(data.slice(o, o + 32)).toBase58(); o += 32;
  const maxSpend = v.getBigUint64(o, true); o += 8;
  const maxSlippageBps = v.getUint16(o, true); o += 2;
  const allowNonce = data[o] === 1; o += 1;
  const whitelist = [];
  for (let i = 0; i < 8; i++) whitelist.push(new W.PublicKey(data.slice(o, o + 32)).toBase58()), o += 32;
  const count = data[o]; o += 1;
  const bump = data[o];
  return { owner, maxSpend, maxSlippageBps, allowNonce, whitelist: whitelist.slice(0, count), count, bump };
}
function decodeVault(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const authority = new W.PublicKey(data.slice(o, o + 32)).toBase58(); o += 32;
  const totalDeposited = v.getBigUint64(o, true); o += 8;
  const withdrawalsThisSlot = v.getUint16(o, true); o += 2;
  const lastWithdrawSlot = v.getBigUint64(o, true); o += 8;
  const maxWithdrawalsPerSlot = v.getUint16(o, true); o += 2;
  const frozen = data[o] === 1; o += 1;
  const frozenUntilSlot = v.getBigUint64(o, true); o += 8;
  return { authority, totalDeposited, withdrawalsThisSlot, lastWithdrawSlot, maxWithdrawalsPerSlot, frozen, frozenUntilSlot };
}

// ---- wallet state ----
let wallet = null; // { publicKey, signTransaction(tx), isPhantom }
let phantomProvider = null;

async function refreshBalance() {
  if (!wallet) return;
  const lamports = await connection.getBalance(wallet.publicKey);
  $("walletBal").textContent = (lamports / 1e9).toFixed(4) + " SOL";
}

async function connectDemoWallet(existingKp) {
  const kp = existingKp || W.Keypair.generate();
  wallet = {
    publicKey: kp.publicKey,
    isPhantom: false,
    signTransaction: async (tx) => { tx.partialSign(kp); return tx; },
  };
  $("walletStatus").textContent = "Dompet demo (dibuat di browser, devnet only).";
  $("walletAddr").textContent = kp.publicKey.toBase58();
  $("btnDemo").disabled = true;
  $("btnPhantom").disabled = true;
  log("dompet demo: " + kp.publicKey.toBase58());
  let bal = await connection.getBalance(kp.publicKey);
  if (bal < 500_000_000) {
    log("meminta airdrop 1 SOL dari faucet devnet...");
    try {
      const sig = await connection.requestAirdrop(kp.publicKey, 1_000_000_000);
      await pollSig(sig, "airdrop");
      log("airdrop masuk: " + explorer(sig));
    } catch (e) {
      log("airdrop gagal: " + (e.message || e) + ". Faucet RPC devnet sudah tutup, minta SOL di https://faucet.solana.com lalu tekan Pakai dompet demo lagi, atau transfer dari wallet kamu sendiri.");
      $("walletStatus").textContent = "Dompet demo belum ada SOL. Minta di faucet.solana.com, lalu hubungkan lagi.";
    }
  } else {
    log("dompet demo sudah berisi " + (bal / 1e9).toFixed(4) + " SOL, airdrop dilewati");
  }
  await refreshBalance();
  await afterConnect();
  return kp.publicKey.toBase58();
}

async function connectPhantom() {
  const provider = window.solana;
  if (!provider || !provider.isPhantom) {
    $("walletStatus").textContent = "Phantom tidak ketemu di browser ini. Pasang ekstensi Phantom, pindah ke devnet, lalu coba lagi, atau pakai dompet demo.";
    log("Phantom tidak ditemukan (window.solana kosong)");
    return;
  }
  try {
    const resp = await provider.connect();
    phantomProvider = provider;
    wallet = {
      publicKey: resp.publicKey,
      isPhantom: true,
      signTransaction: (tx) => provider.signTransaction(tx),
    };
    $("walletStatus").textContent = "Terhubung lewat Phantom (devnet).";
    $("walletAddr").textContent = resp.publicKey.toBase58();
    $("btnDemo").disabled = true;
    $("btnPhantom").disabled = true;
    log("Phantom terhubung: " + resp.publicKey.toBase58());
    await refreshBalance();
    await afterConnect();
  } catch (e) {
    $("walletStatus").textContent = "Koneksi Phantom dibatalkan.";
    log("Phantom connect dibatalkan: " + (e.message || e));
  }
}

async function afterConnect() {
  $("btnPolicy").disabled = false;
  $("btnS1").disabled = false;
  $("btnS2").disabled = false;
  $("btnS3").disabled = false;
  $("btnAll").disabled = false;
  await loadPolicy();
}

async function loadPolicy() {
  const pda = policyPda(wallet.publicKey);
  const info = await connection.getAccountInfo(pda);
  if (!info) {
    $("policyKv").innerHTML = "Belum ada policy untuk wallet ini.<br>PDA: <b>" + pda.toBase58() + "</b>";
    return null;
  }
  const p = decodePolicy(info.data);
  $("policyKv").innerHTML =
    "PDA: <b>" + pda.toBase58() + "</b><br>" +
    "Batas belanja: <b>" + (Number(p.maxSpend) / 1e9) + " SOL</b> per transaksi<br>" +
    "Slippage maksimal: <b>" + (p.maxSlippageBps / 100).toFixed(2) + "%</b><br>" +
    "Durable nonce: <b>" + (p.allowNonce ? "diizinkan" : "DILARANG") + "</b><br>" +
    "Whitelist: <b>" + p.count + " program</b>";
  return p;
}

// ---- transaction sending (raw + polling, no websocket confirm) ----
async function pollSig(sig, label, tries = 60) {
  for (let i = 0; i < tries; i++) {
    const res = await connection.getSignatureStatuses([sig]);
    const v = res && res.value && res.value[0];
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
      return v;
    }
    await sleep(1000);
  }
  throw new Error(label + ": tidak ada konfirmasi untuk " + sig);
}

async function sendTx(ixs, label) {
  const tx = new W.Transaction();
  tx.add(...ixs);
  tx.feePayer = wallet.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  const signed = await wallet.signTransaction(tx);
  let sig;
  try {
    sig = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
  } catch (e) {
    // Preflight simulation failed: tx tidak pernah dikirim. Kembalikan
    // error + logs supaya skenario yang MENGHARAPKAN revert bisa mencatatnya.
    const logs = e.logs || e.transactionLogs || [];
    return { sig: "", err: e.message || String(e), logs };
  }
  const status = await pollSig(sig, label);
  let logs = [];
  try {
    const parsed = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    logs = (parsed && parsed.meta && parsed.meta.logMessages) || [];
  } catch { /* logs best-effort */ }
  return { sig, err: status.err || null, logs };
}

const logsContain = (logs, needle) => (logs || []).some((l) => l.includes(needle));

// ---- instruction builders ----
function buildInitializePolicyIx(pda, opts) {
  return new W.TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat(
      hexToBytes(DISC.initialize_policy),
      u64le(opts.maxSpendLamports),
      u16le(opts.maxSlippageBps),
      new Uint8Array([opts.allowDurableNonce ? 1 : 0]),
      u32le(opts.allowedPrograms.length),
      ...opts.allowedPrograms.map((p) => new W.PublicKey(p).toBuffer()),
    ),
  });
}
function buildInitializeVaultIx(pda, maxPerSlot) {
  return new W.TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat(hexToBytes(DISC.initialize_vault), u16le(maxPerSlot)),
  });
}
function buildDepositIx(pda, amount) {
  return new W.TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat(hexToBytes(DISC.deposit), u64le(amount)),
  });
}
function buildWithdrawIx(pda, amount) {
  return new W.TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
    ],
    data: concat(hexToBytes(DISC.withdraw), u64le(amount)),
  });
}
function buildDexInitializeIx(pda, rateBps) {
  return new W.TransactionInstruction({
    programId: DEX_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: concat(hexToBytes(DISC.dex_initialize), u64le(rateBps)),
  });
}
function buildDexSetRateIx(pda, rateBps) {
  return new W.TransactionInstruction({
    programId: DEX_ID,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
    ],
    data: concat(hexToBytes(DISC.dex_set_rate), u64le(rateBps)),
  });
}
function buildGuardedSwapIx(p, ixData, minOut) {
  return new W.TransactionInstruction({
    programId: GUARD_ID,
    keys: [
      { pubkey: p.policyPda, isSigner: false, isWritable: false },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      { pubkey: p.sourceTokenAccount, isSigner: false, isWritable: true },
      { pubkey: p.destTokenAccount, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: DEX_ID, isSigner: false, isWritable: false },
      ...p.dexAccounts,
    ],
    data: concat(hexToBytes(DISC.guarded_swap), u32le(ixData.length), ixData, u64le(minOut)),
  });
}
// SPL token instructions, built by hand (no spl-token bundle needed).
function buildInitializeMintIx(mint, decimals) {
  return new W.TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: RENT_SYSVAR, isSigner: false, isWritable: false },
    ],
    data: concat(new Uint8Array([0, decimals]), wallet.publicKey.toBuffer(), new Uint8Array([0])),
  });
}
function buildCreateAtaIx(ata, owner, mint) {
  return new W.TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array(0),
  });
}
function buildMintToIx(mint, dest, amount) {
  return new W.TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
    ],
    data: concat(new Uint8Array([7]), u64le(amount)),
  });
}

function setBadge(id, cls, text) {
  const b = $(id);
  b.className = "badge " + cls;
  b.textContent = text;
}

// ---- setup ----
async function ensurePolicy() {
  let policy = await loadPolicy();
  if (policy) { log("policy sudah ada, dipakai lagi"); return policy; }
  const pda = policyPda(wallet.publicKey);
  log("membuat policy di " + pda.toBase58());
  const r = await sendTx([buildInitializePolicyIx(pda, {
    maxSpendLamports: 500_000_000,
    maxSlippageBps: 500,
    allowDurableNonce: false,
    allowedPrograms: [
      W.SystemProgram.programId.toBase58(),
      DEX_ID.toBase58(),
      TOKEN_PROGRAM_ID.toBase58(),
    ],
  })], "initialize_policy");
  if (r.err) throw new Error("initialize_policy gagal: " + JSON.stringify(r.err));
  log("policy dibuat: " + explorer(r.sig));
  $("policyResult").innerHTML = 'Policy dibuat. <a href="' + explorer(r.sig) + '" target="_blank" rel="noopener">Lihat di Explorer</a>';
  await refreshBalance();
  return await loadPolicy();
}

// ---- scenario 1: durable nonce blocked client-side ----
async function scenario1() {
  setBadge("badge1", "wait", "Berjalan...");
  $("res1").textContent = "";
  log("=== Skenario 1: durable nonce ===");
  const policy = await loadPolicy();
  if (!policy) { $("res1").innerHTML = "Buat policy dulu."; setBadge("badge1", "idle", "Belum jalan"); return false; }
  try {
    if (!policy.allowNonce) {
      const err = new Error("DurableNonceBlocked: policy melarang transaksi durable-nonce. Transaksi yang ditandatangani sekarang bisa dipakai berminggu-minggu lagi tanpa kamu tahu.");
      err.code = "DurableNonceBlocked";
      throw err;
    }
    $("res1").innerHTML = '<span class="err">GAGAL: client tidak memblokir transaksi nonce.</span>';
    setBadge("badge1", "blocked", "Gagal");
    return false;
  } catch (e) {
    if (e.code === "DurableNonceBlocked") {
      log("PASS: client menolak membangun transaksi nonce (DurableNonceBlocked, tidak ada tx dikirim)");
      $("res1").innerHTML = '<span class="ok">DIBLOKIR di client, sebelum ditandatangani.</span><br>' +
        '<span class="err">DurableNonceBlocked</span><br>Policy di ' + policyPda(wallet.publicKey).toBase58() +
        ' melarang durable nonce, jadi tidak ada transaksi yang dikirim. Tidak ada signature, dan memang begitu desainnya: program tidak bisa melihat blockhash.';
      setBadge("badge1", "blocked", "Diblokir client-side");
      window.__demoResults = window.__demoResults || {};
      window.__demoResults.s1 = { status: "PASS", mechanism: "client-side DurableNonceBlocked, no tx sent" };
      return true;
    }
    throw e;
  }
}

// ---- scenario 2: sandwich swap ----
async function scenario2() {
  setBadge("badge2", "wait", "Berjalan...");
  $("res2").textContent = "";
  log("=== Skenario 2: sandwich swap ===");
  const policy = await loadPolicy();
  if (!policy) { $("res2").innerHTML = "Buat policy dulu."; setBadge("badge2", "idle", "Belum jalan"); return false; }
  const pPda = policyPda(wallet.publicKey);
  const dPda = dexPda(wallet.publicKey);

  const mintA = W.Keypair.generate();
  const mintB = W.Keypair.generate();
  const rentMint = await connection.getMinimumBalanceForRentExemption(82);
  const ixs = [];
  for (const mint of [mintA, mintB]) {
    ixs.push(W.SystemProgram.createAccount({
      fromPubkey: wallet.publicKey, newAccountPubkey: mint.publicKey,
      lamports: rentMint, space: 82, programId: TOKEN_PROGRAM_ID,
    }));
    ixs.push(buildInitializeMintIx(mint.publicKey, 6));
  }
  const userA = ataAddress(wallet.publicKey, mintA.publicKey);
  const userB = ataAddress(wallet.publicKey, mintB.publicKey);
  const poolA = ataAddress(dPda, mintA.publicKey, true);
  const poolB = ataAddress(dPda, mintB.publicKey, true);
  for (const [ata, owner, mint] of [[userA, wallet.publicKey, mintA.publicKey], [userB, wallet.publicKey, mintB.publicKey], [poolA, dPda, mintA.publicKey], [poolB, dPda, mintB.publicKey]]) {
    ixs.push(buildCreateAtaIx(ata, owner, mint));
  }
  ixs.push(buildMintToIx(mintA.publicKey, userA, 1_000_000));
  ixs.push(buildMintToIx(mintB.publicKey, poolB, 10_000_000));
  // Mint keypairs must sign the setup tx too.
  const setupTx = new W.Transaction();
  setupTx.add(...ixs);
  setupTx.feePayer = wallet.publicKey;
  setupTx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  setupTx.partialSign(mintA, mintB);
  const setupSigned = await wallet.signTransaction(setupTx);
  let setupSig;
  try {
    setupSig = await connection.sendRawTransaction(setupSigned.serialize(), { skipPreflight: false });
  } catch (e) {
    $("res2").innerHTML = '<span class="err">Setup token gagal: ' + esc(e.message || e) + "</span>";
    setBadge("badge2", "blocked", "Gagal"); return false;
  }
  await pollSig(setupSig, "token_setup");
  log("token setup: " + explorer(setupSig));

  const dexInfo = await connection.getAccountInfo(dPda);
  if (!dexInfo) {
    const r = await sendTx([buildDexInitializeIx(dPda, 10_000)], "dex_initialize");
    if (r.err) throw new Error("dex initialize gagal: " + JSON.stringify(r.err));
    log("dex initialize (rate 1:1): " + explorer(r.sig));
  } else {
    const r = await sendTx([buildDexSetRateIx(dPda, 10_000)], "dex_set_rate_10000");
    if (r.err) throw new Error("dex set_rate gagal: " + JSON.stringify(r.err));
    log("dex rate direset ke 1:1: " + explorer(r.sig));
  }

  const dexAccounts = [
    { pubkey: dPda, isSigner: false, isWritable: false },
    { pubkey: poolA, isSigner: false, isWritable: true },
    { pubkey: poolB, isSigner: false, isWritable: true },
    { pubkey: userA, isSigner: false, isWritable: true },
    { pubkey: userB, isSigner: false, isWritable: true },
    { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  const swapIx = (amountIn, minOut) => buildGuardedSwapIx(
    { policyPda: pPda, sourceTokenAccount: userA, destTokenAccount: userB, dexAccounts },
    concat(hexToBytes(DISC.dex_swap), u64le(amountIn)),
    minOut,
  );
  const balB = async () => BigInt((await connection.getTokenAccountBalance(userB)).value.amount);

  const beforeB = await balB();
  const fair = await sendTx([swapIx(100_000, 100_000)], "guarded_swap_fair");
  const afterB = await balB();
  const fairOk = !fair.err && (afterB - beforeB) === 100_000n;
  log("fair swap: " + (fair.sig ? explorer(fair.sig) : "(tidak ada sig)") + (fairOk ? " OK (+100000 B)" : " UNEXPECTED err=" + JSON.stringify(fair.err)));
  if (!fairOk) {
    $("res2").innerHTML = '<span class="err">Swap adil gagal, cek log. err: ' + esc(JSON.stringify(fair.err)) + "</span>";
    setBadge("badge2", "blocked", "Gagal"); return false;
  }

  const rateTx = await sendTx([buildDexSetRateIx(dPda, 5_000)], "dex_set_rate_5000");
  if (rateTx.err) throw new Error("dex set_rate 5000 gagal: " + JSON.stringify(rateTx.err));
  log("dex rate dipotong setengah (sandwich): " + explorer(rateTx.sig));

  const blocked = await sendTx([swapIx(100_000, 100_000)], "guarded_swap_sandwich");
  const hit = !!blocked.err && logsContain(blocked.logs, "SlippageExceeded");
  log("sandwich swap: " + (blocked.sig ? explorer(blocked.sig) : "(tidak ada sig, preflight gagal)") + (hit ? " DIBLOKIR SlippageExceeded" : " UNEXPECTED err=" + JSON.stringify(blocked.err)));
  if (hit) {
    $("res2").innerHTML = '<span class="ok">Swap adil: +100.000 B.</span> <a href="' + explorer(fair.sig) + '" target="_blank" rel="noopener">Explorer</a><br>' +
      '<span class="ok">Sandwich DIBLOKIR di chain: SlippageExceeded.</span><br>' +
      '<span class="err">Harga dipotong setengah sebelum swap kamu, Guard menolak karena output di bawah minimum. Dana tetap di tempat, transaksi tidak pernah dikirim.</span>';
    setBadge("badge2", "blocked", "Diblokir on-chain");
    window.__demoResults = window.__demoResults || {};
    window.__demoResults.s2 = { status: "PASS", fairSwapSig: fair.sig, rateHalvedSig: rateTx.sig, blockedError: "SlippageExceeded" };
    await refreshBalance();
    return true;
  }
  $("res2").innerHTML = '<span class="err">Swap sandwich tidak terblokir seperti yang diharapkan. err: ' + esc(JSON.stringify(blocked.err)) + "</span>";
  setBadge("badge2", "blocked", "Gagal"); return false;
}

// ---- scenario 3: circuit breaker ----
async function scenario3() {
  setBadge("badge3", "wait", "Berjalan...");
  $("res3").textContent = "";
  log("=== Skenario 3: circuit breaker ===");
  const vPda = vaultPda(wallet.publicKey);
  const vaultInfo = await connection.getAccountInfo(vPda);
  if (!vaultInfo) {
    const r = await sendTx([buildInitializeVaultIx(vPda, 3)], "initialize_vault");
    if (r.err) throw new Error("initialize_vault gagal: " + JSON.stringify(r.err));
    log("vault dibuat (maks 3 penarikan/slot): " + explorer(r.sig));
  } else {
    log("vault sudah ada, dipakai lagi");
  }
  const dep = await sendTx([buildDepositIx(vPda, 100_000_000)], "vault_deposit");
  if (dep.err) throw new Error("deposit gagal: " + JSON.stringify(dep.err));
  log("deposit 0,1 SOL ke vault: " + explorer(dep.sig));

  // Deterministic trip: four withdraw instructions in ONE transaction, so
  // all four run in the same slot. The 1st-3rd succeed (limit is 3/slot),
  // the 4th trips the breaker and returns Ok (no lamports move), and the
  // freeze persists because the transaction succeeds. Firing parallel
  // transactions is flaky: they land in different slots and just drain
  // the vault instead of tripping it.
  let trippedSig = null, trippedLogs = [];
  for (let attempt = 0; attempt < 3 && !trippedSig; attempt++) {
    const ixs = [];
    for (let i = 0; i < 4; i++) ixs.push(buildWithdrawIx(vPda, 10_000_000 + i));
    const r = await sendTx(ixs, "withdraw_burst");
    if (r.err) { log("withdraw burst gagal: " + JSON.stringify(r.err)); continue; }
    if (logsContain(r.logs, "Circuit breaker tripped")) {
      trippedSig = r.sig;
      trippedLogs = r.logs;
    }
    const after = await connection.getAccountInfo(vPda);
    const frozen = after ? decodeVault(after.data).frozen : false;
    log("percobaan " + (attempt + 1) + ": trip " + (trippedSig ? "terlihat" : "belum") + ", vault frozen=" + frozen);
    if (frozen && !trippedSig) trippedSig = r.sig;
  }

  if (!trippedSig) {
    $("res3").innerHTML = '<span class="err">Circuit breaker tidak terpicu setelah 3 percobaan.</span>';
    setBadge("badge3", "blocked", "Gagal"); return false;
  }
  const vaultNow = await connection.getAccountInfo(vPda);
  const decoded = decodeVault(vaultNow.data);
  const again = await sendTx([buildWithdrawIx(vPda, 10_000_000)], "withdraw_while_frozen");
  const frozenHit = !!again.err && logsContain(again.logs, "VaultFrozen");
  log("withdraw saat beku: " + (again.sig ? explorer(again.sig) : "(tidak ada sig)") + (frozenHit ? " DIBLOKIR VaultFrozen" : " UNEXPECTED err=" + JSON.stringify(again.err)));
  if (decoded.frozen && frozenHit) {
    $("res3").innerHTML = '<span class="ok">Circuit breaker terpicu.</span> <a href="' + explorer(trippedSig) + '" target="_blank" rel="noopener">Explorer</a><br>' +
      'Vault membeku sampai slot ' + decoded.frozenUntilSlot + '.<br>' +
      '<span class="ok">Penarikan berikutnya DITOLAK: VaultFrozen.</span> Deposit: <a href="' + explorer(dep.sig) + '" target="_blank" rel="noopener">Explorer</a>';
    setBadge("badge3", "blocked", "Vault beku, VaultFrozen");
    window.__demoResults = window.__demoResults || {};
    window.__demoResults.s3 = { status: "PASS", trippedSig, depositSig: dep.sig, frozenUntilSlot: decoded.frozenUntilSlot.toString() };
    await refreshBalance();
    return true;
  }
  $("res3").innerHTML = '<span class="err">Vault tidak beku seperti yang diharapkan.</span>';
  setBadge("badge3", "blocked", "Gagal"); return false;
}

// ---- wiring ----
$("btnDemo").addEventListener("click", () => connectDemoWallet().catch((e) => { log("ERROR: " + (e.message || e)); }));
$("btnPhantom").addEventListener("click", () => connectPhantom().catch((e) => { log("ERROR: " + (e.message || e)); }));
$("btnPolicy").addEventListener("click", () => ensurePolicy().catch((e) => { log("ERROR: " + (e.message || e)); $("policyResult").innerHTML = '<span class="err">' + esc(e.message || e) + "</span>"; }));
$("btnS1").addEventListener("click", () => scenario1().catch((e) => { log("ERROR S1: " + (e.message || e)); setBadge("badge1", "blocked", "Error"); }));
$("btnS2").addEventListener("click", () => scenario2().catch((e) => { log("ERROR S2: " + (e.message || e)); setBadge("badge2", "blocked", "Error"); }));
$("btnS3").addEventListener("click", () => scenario3().catch((e) => { log("ERROR S3: " + (e.message || e)); setBadge("badge3", "blocked", "Error"); }));
$("btnAll").addEventListener("click", () => runAll().catch((e) => { log("ERROR runAll: " + (e.message || e)); }));

async function runAll() {
  window.__demoResults = {};
  window.__demoDone = false;
  $("btnAll").disabled = true;
  $("allStatus").textContent = "Menjalankan semua skenario...";
  try {
    await ensurePolicy();
    const r1 = await scenario1();
    await sleep(1200);
    const r2 = await scenario2();
    await sleep(1200);
    const r3 = await scenario3();
    $("allStatus").textContent = "Selesai: S1 " + (r1 ? "PASS" : "FAIL") + ", S2 " + (r2 ? "PASS" : "FAIL") + ", S3 " + (r3 ? "PASS" : "FAIL") + ".";
    log("RUN ALL SELESAI: S1=" + r1 + " S2=" + r2 + " S3=" + r3);
  } finally {
    window.__demoDone = true;
    $("btnAll").disabled = false;
  }
}

// Hooks for scripted capture (headless/headed driver). The driver funds a
// throwaway demo keypair itself and injects it, so the run never depends
// on the closed RPC faucet.
window.__guardDemo = {
  connectDemoWallet: (secretArray) => {
    const kp = secretArray ? W.Keypair.fromSecretKey(Uint8Array.from(secretArray)) : null;
    return connectDemoWallet(kp);
  },
  runAll,
  scenario1, scenario2, scenario3,
  ensurePolicy,
};
window.__demoDone = false;
window.__demoResults = {};
if (new URLSearchParams(location.search).get("autodemo") === "1") {
  window.addEventListener("load", () => {
    setTimeout(() => {
      connectDemoWallet().then(() => runAll()).catch((e) => { log("ERROR autodemo: " + (e.message || e)); window.__demoDone = true; });
    }, 1500);
  });
}
