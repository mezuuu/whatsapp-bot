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
Hugging Face saat ini mensyaratkan paket berbayar untuk membuat Docker Space. Pengguna yang memenuhi syarat untuk ZeroGPU gratis dapat melihat adapter eksperimen Gradio di `../hf-gradio/README.md`; adapter itu bukan jaminan layanan 24/7.

## Environment Variables (Secrets di Hugging Face Spaces)
Tambahkan di **Settings -> Variables and secrets**:
- `ADMIN_PASSWORD_HASH` *(Secret)*: Hash scrypt dari password dashboard. Buat dengan `npm run hash-password`.
- `CORS_ORIGIN` *(Variable)*: URL Vercel frontend kamu, misal `https://nama-project.vercel.app`.
- `DEFAULT_PACK_NAME` *(Variable, opsional)*: Default nama pack jika user mengetik `/s` atau `/sa` tanpa titik (default: `Mezuu Sticker`).
- **AI Chatbot Secrets (opsional, bisa lebih dari 1 key dipisah koma untuk backup):**
  - `GEMINI_API_KEYS`, `OPENAI_API_KEYS`, `ANTHROPIC_API_KEYS`, `DEEPSEEK_API_KEYS`, `GROK_API_KEYS`, `KIMI_API_KEYS`, `OPENROUTER_API_KEYS`
  - `AI_FALLBACK_ORDER` *(Variable, opsional)*: Urutan fallback provider (default: `gemini,gpt,claude,deepseek,grok,kimi,openrouter,custom`).

Dashboard tetap menggunakan password aslinya saat login; server hanya menyimpan hash. Jangan isi `ADMIN_PASSWORD_HASH` dengan password biasa. Aplikasi sengaja tidak menerima `ADMIN_PASSWORD` sebagai fallback.

Untuk membuat hash, jalankan `npm run hash-password` dari folder `backend`, masukkan password dashboard, lalu salin hanya hash yang dihasilkan ke Secret `ADMIN_PASSWORD_HASH`. Nilai ini juga digunakan dengan nama yang sama di `.env` lokal dan root `.env` untuk Docker Compose.

Direktori sesi WhatsApp default adalah `backend/auth_info` secara lokal dan `/app/auth_info` di Docker. Proses logout menghapus isi direktori, bukan direktori induknya. Pastikan lokasi yang dipakai melalui `AUTH_DIR` dapat ditulis oleh user proses Node.js.
