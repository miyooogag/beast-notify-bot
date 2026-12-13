# BEAST Notify Bot

Bot Telegram pemberitahuan + pricelist BEAST STORE.

Fitur:
- Welcome anggota baru grup (set teks/foto, on/off, preview, reset)
- Pricelist per kategori dari katalog BEAST STORE (Supabase)
- Kata kunci produk: ketik `am`, `capcut`, `canva`, `neflix`, `disney`, `yt`, dll langsung keluar pricelist produk itu
- Broadcast pemberitahuan owner ke grup yang dikenal bot
- State welcome + daftar grup disimpan di Supabase (tidak hilang saat restart)

Environment variables:
- `TELEGRAM_BOT_TOKEN` (wajib, dari BotFather)
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `ADMIN_TELEGRAM_USERNAME` (default Miyoooo7b)
- `ADMIN_TELEGRAM_ID` (opsional)
- `STORE_URL` (opsional)
