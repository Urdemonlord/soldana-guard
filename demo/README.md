# SolDana Guard demo (static frontend)

Demo interaktif untuk Dev3pack Global Hackathon 2026. Satu halaman statis,
tanpa build step: buka `index.html` di browser dan hubungkan Phantom
(devnet) atau pakai dompet demo.

## Yang ditunjukkan

1. **Serangan durable nonce**: policy melarang durable nonce, client membaca
   Policy PDA dan menolak membangun transaksi itu sebelum ditandatangani.
   Tidak ada transaksi yang dikirim, dan memang begitu desainnya (program
   tidak bisa melihat blockhash, jadi tidak ada revert on-chain).
2. **Sandwich swap**: swap yang adil jalan dulu (+100.000 B), lalu rate
   dipotong setengah sebelum swap kamu. `guarded_swap` revert dengan
   `SlippageExceeded`, dana tetap di tempat.
3. **Circuit breaker vault**: deposit 0,1 SOL, lalu empat penarikan dalam
   satu transaksi. Penarikan keempat melewati batas tiga per slot dan
   memicu circuit breaker, vault membeku, penarikan berikutnya ditolak
   dengan `VaultFrozen`.

## Cara pakai

- **Phantom**: pasang ekstensi Phantom, pindah ke devnet, tekan "Hubungkan
  Phantom". Policy dibuat untuk wallet kamu (0,5 SOL batas belanja,
  slippage 5%, durable nonce dilarang).
- **Dompet demo**: dibuat di browser kamu, didanai dari faucet devnet.
  Faucet RPC devnet sudah tutup (HTTP 410), jadi kalau airdrop gagal,
  minta SOL di https://faucet.solana.com lalu hubungkan lagi. Dompet demo
  tidak pernah meninggalkan browser.

## Catatan teknis

- `vendor/solana-web3.iife.min.js` adalah `@solana/web3.js` 1.98.0 yang
  di-vendor, supaya demo tidak bergantung pada CDN.
- Semua pengiriman transaksi memakai `sendRawTransaction` + polling
  `getSignatureStatuses`, bukan websocket confirm, supaya tetap jalan di
  jaringan yang memblokir websocket.
- Parameter `?rpc=` bisa mengarahkan demo ke RPC lain (dipakai saat
  perekaman video, karena Chromium di sandbox tidak bisa mencapai
  api.devnet.solana.com langsung).
- Program devnet: Guard `5XeayPhkQW1QyG2siahkV6zhYArxsx2uEhxJu5vjEy3S`,
  mock DEX `G2UsVQWBhPXbR8T8n6QqbWeCuySR8vGA7UM7T2yd7R7D`.

## Video demo

`../video/soldana-guard-demo.mp4` (1:29, narasi Bahasa Indonesia, subtitle
dibakar di dalam video). Semua transaksi di video itu nyata di devnet.
