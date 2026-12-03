---
title: WhatsApp Sticker Bot Backend
colorFrom: green
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---

# WhatsApp Sticker Bot — Backend (Hugging Face Spaces Docker)

Backend Node.js + Baileys + FFmpeg untuk membuat Sticker Gambar, Sticker Video, dan Native Sound Sticker WhatsApp.

## Environment Variables (Secrets di Hugging Face Spaces)
Tambahkan di **Settings -> Variables and secrets**:
- `ADMIN_PASSWORD_HASH` *(Secret)*: Hash scrypt dari password dashboard. Buat dengan `npm run hash-password`.
- `CORS_ORIGIN` *(Variable)*: URL Vercel frontend kamu, misal `https://nama-project.vercel.app`.
- `DEFAULT_PACK_NAME` *(Variable, opsional)*: Default nama pack jika user mengetik `/s` atau `/sa` tanpa titik (default: `Mezuu Sticker`).

Dashboard tetap menggunakan password aslinya saat login; server hanya menyimpan hash.
