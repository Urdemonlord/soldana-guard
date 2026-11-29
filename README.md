# SolDana Guard

Opt-in on-chain transaction guard buat pengguna Solana. Dibangun buat Dev3pack Global Hackathon 2026.

**Program ID (devnet): `5XeayPhkQW1QyG2siahkV6zhYArxsx2uEhxJu5vjEy3S`**

Explorer (setelah deploy): https://explorer.solana.com/address/5XeayPhkQW1QyG2siahkV6zhYArxsx2uEhxJu5vjEy3S?cluster=devnet

## Demo

Coba langsung di browser (devnet, Phantom atau dompet demo): https://urdemonslord.github.io/soldana-guard/demo/

Video demo (1:29, Bahasa Indonesia): [video/soldana-guard-demo.mp4](video/soldana-guard-demo.mp4)

Tiga skenario live: serangan durable nonce diblokir client-side, sandwich swap revert `SlippageExceeded`, vault drain memicu circuit breaker (`VaultFrozen`).

## Masalahnya

Dua insiden terbesar Solana 2026 punya akar yang sama: transaksi yang ditandatangani user dipakai di luar yang dia kira.

- **Drift, 1 April 2026, minimal US$270 juta.** Penyerang pakai durable nonce: approval yang ditandatangani berminggu-minggu sebelumnya tetap valid, lalu dipakai buat nguras protokol. Solana sekarang ngajuin SIMD-0723 buat menghapus durable nonce.
- **Loopscale, 5 November 2026.** Vault SOL dan USDC diserang berulang selama seminggu, satu pinjaman 4.597 SOL lolos karena salah harga collateral.

Guard nggak bisa memperbaiki Drift atau Loopscale. Yang dia lakukan: ngasih user alat buat ngejaga transaksinya sendiri, dengan aturan yang ditegakin on-chain.

## Cara kerja

User bikin Policy PDA berisi aturannya sendiri: batas belanja per transaksi, slippage maksimal, whitelist program yang dipercaya, dan apakah durable nonce diizinkan. Terus semua transaksi sensitif dirutekan lewat program Guard:

1. `initialize_policy` / `update_policy`: bikin dan ubah Policy PDA.
2. `guarded_execute`: eksekusi CPI generik. Target program harus ada di whitelist, dan program ngecek saldo guard account sebelum dan sesudah CPI. Kalau pengeluaran melewati batas policy, transaksi di-revert.
3. `guarded_swap`: swap token lewat DEX dengan minimum output yang ditegakin on-chain. Kalau token yang diterima di bawah minimum (harga bergerak gara-gara sandwich), transaksi di-revert dengan `SlippageExceeded`.
4. Vault demo + circuit breaker: `initialize_vault`, `deposit`, `withdraw`, `unfreeze`. Penarikan di atas batas per slot otomatis membekukan vault (`CircuitBreakerTriggered`).

Durable nonce ditegakkan di client (`client/guard.js`), bukan di program. Program tidak bisa melihat blockhash transaksi, jadi tidak ada revert on-chain buat nonce. Client baca Policy PDA dan menolak membangun transaksi nonce kalau policy melarang. Lihat DESIGN.md buat penjelasan lengkapnya.

## Yang program ini TIDAK bisa

- Mencegat transaksi sembarangan. Program cuma bisa ngatur instruksi yang dikirim ke dia. User cuma kejaga selama dia pakai Guard client. Situs drainer tidak akan ngerute lewat Guard.
- Melindungi protokol pihak ketiga. Vault di sini adalah vault demo milik program ini, buat nunjukin mekanisme circuit breaker. Drift dan Loopscale tidak pakai Guard.

## Demo (3 skenario, devnet)

1. **Serangan durable nonce**: client coba bikin transaksi nonce saat policy melarang. Client menolak sebelum tanda tangan, dengan Policy PDA sebagai bukti.
2. **Sandwich swap**: rate mock DEX digeser sebelum swap user. `guarded_swap` revert dengan `SlippageExceeded`, dana tidak keluar.
3. **Vault drain cepat**: penarikan berulang dalam satu slot memicu `CircuitBreakerTriggered`, vault membeku.

## Yang dibangun sebelum hackathon vs selama hackathon

Aturan hackathon mengizinkan pre-build asal transparan. Pembagiannya:

**Dibangun sebelum hackathon (16-17 November 2026):**
- Kerangka proyek Anchor, `lib.rs` program `soldana_guard` + `mock_dex` (fixture demo), test Anchor, client `guard.js`, dokumen DESIGN.md dan README ini.

**Dibangun selama hackathon (27-29 November 2026):**
- Deploy ke devnet, 28 November 2026: guard `5XeayPhkQW1QyG2siahkV6zhYArxsx2uEhxJu5vjEy3S` di slot 526956652 (upgrade ke build fix `cbc664dc`, tx `3PMmDLQf9pB3A3ngrRKM6XZMHYLajcpN9wACTb1Ah3tUiFdBpEGszwCSvN4Y9GhTxcwuhrzD4PnJsCAEmxpB3n8K`); mock DEX `G2UsVQWBhPXbR8T8n6QqbWeCuySR8vGA7UM7T2yd7R7D` di slot 526955446 (fixture demo).
- E2E di devnet 3/3 PASS (`scripts/e2e-devnet-results.json`): durable nonce diblokir client-side; sandwich revert `SlippageExceeded` (fair swap `4LQnGFyzkPUaTXAQoZtiH7e8ShjuLFbGdMpkbuqeUZ8RS9FpTy8ytWX23FQQJLe5Vy2zTHJMLuy35p3wRNiwB4pX`, rate digeser `QpPmsA1poY8zi4Y2rYccnguvf66Y2FP5UFF5StudR4YTRpQJKhxCWJa3gDzYiNiRTKtTsfYvcrXCaJExSNbFcuY`); circuit breaker `VaultFrozen` sampai slot 526957352 (trip `3rDZk1KKkZSF8mbFGBmLFkMYRyjczbZX8g4ovP4BPKavejxxttbo54P6v9RhKFhhs7UYTVmNWRVtYpsvwGy6GdM5`).
- Deposit terverifikasi di devnet: 0,01 SOL, `totalDeposited` 0 ke 10000000 (tx `2PRbZhLURvnxx9DQzhaH7God2jLAW1gV2xfVfnBQmpViyEPvDfp1LJieUkjeNpbf3WLfLLBDbQ3hFCuf6RGzxsc5`).
- Demo live di GitHub Pages (https://urdemonlord.github.io/soldana-guard/demo/) dan video demo 1:29 direkam, tiga skenario devnet asli.
- Submitted ke Dev3pack Global Hackathon 2026, 29 November 2026 pukul 12:16 WIB, kategori Infrastructure / Dev Tools.
- Batas yang tetap berlaku: durable nonce ditegakkan client-side, bukan on-chain; mock DEX cuma fixture demo; Phantom connect di browser sungguhan belum terverifikasi, video pakai dompet demo.

## Menjalankan test

`anchor test` butuh local validator (UDP). Tidak bisa jalan di sandbox Muse. Jalankan di VPS atau mesin lokal:

```
anchor test
```

## Struktur

```
programs/soldana_guard/src/lib.rs  program utama (Policy, guarded_execute, guarded_swap, vault)
programs/mock_dex/src/lib.rs       fixture demo saja, bukan bagian submission
tests/soldana_guard.ts             test Anchor (policy, execute, swap, vault breaker)
client/guard.js                    client ESM: PDA, decode policy, durable-nonce gate, simulasi
DESIGN.md                          arsitektur + koreksi kejujuran
demo/                              demo interaktif statis (GitHub Pages)
video/soldana-guard-demo.mp4       video demo 1:29
video/soldana-guard-demo-screenshot.png  screenshot demo
assets/soldana-guard-project-image.png  project image buat form submission
```

## Lisensi

MIT. Copyright (c) 2026 Hasrinata Arya Afendi.
