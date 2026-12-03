# WhatsApp Sticker & Sound Sticker Bot

Proyek ini terbagi menjadi dua bagian:
- `backend/` — Engine Bot WhatsApp (`@whiskeysockets/baileys` + `FFmpeg` + `Express` + `Socket.IO`) siap deploy ke **Hugging Face Spaces (Docker)**.
- `frontend/` — Web Dashboard (QR Code, Pairing Code, Status & Log Real-Time) siap deploy ke **Vercel**.

---

## Fitur & Format Perintah WhatsApp
- `/s` + Gambar → Sticker gambar (static WebP 512x512)
- `/s` + Video → Sticker video (animated WebP 512x512, tanpa suara)
- `/sa` + Video → **Native Sound Sticker** (animated WebP + audio Ogg Opus)
- `/s.NamaPack` atau `/sa.NamaPack` → Mengatur nama pack sticker sesuai input user, dengan **Author watermark tetap `Mezuu.dev`**
- Pesan di **chat pribadi** yang diawali `/` namun formatnya salah atau tanpa media → Bot membalas panduan penggunaan. Chat biasa tanpa `/` diabaikan.
- Pesan di **grup** wajib men-tag nomor bot terlebih dahulu sebelum `/` (contoh: `@bot /s` atau `@bot /sa.NamaPack`). Jika tidak men-tag bot atau tidak ada `/` setelah tag, pesan di grup diabaikan.

---

## 1. Menjalankan Secara Lokal (Tanpa Docker)

### Backend
```bash
cd backend
cp .env.example .env
npm install
npm run hash-password
npm start
```
Masukkan password dashboard saat diminta, lalu simpan hash yang dihasilkan sebagai `ADMIN_PASSWORD_HASH` di `.env` backend. Isi `CORS_ORIGIN` dengan origin frontend yang diizinkan.
Backend berjalan di `http://localhost:7860`.
Jangan isi `ADMIN_PASSWORD_HASH` dengan password biasa; aplikasi tidak memakai `ADMIN_PASSWORD` dan tidak melakukan fallback ke plaintext.

### Frontend (Vite + React)
Buka terminal baru:
```bash
cd frontend
npm install
npm run dev
```
Lalu buka `http://localhost:3000` di browser, isi Backend URL `http://localhost:7860` dan password dashboard.
Password hanya digunakan selama tab aktif dan tidak disimpan di `localStorage`.

---

## 2. Menjalankan Secara Lokal dengan Docker
Pastikan Docker Desktop aktif, lalu di root folder proyek:
```bash
cp .env.example .env
cd backend
npm run hash-password
cd ..
# Simpan hash hasil perintah sebagai ADMIN_PASSWORD_HASH di .env root
docker compose up --build
```
Set `CORS_ORIGIN` di `.env` root ke origin frontend yang diizinkan.

---

## 3. Deploy Backend ke Hugging Face Spaces (Docker)
> **Penting:** Hugging Face Docker Spaces memerlukan paket berbayar untuk dibuat. Jika akunmu menggunakan Gradio ZeroGPU gratis, adapter eksperimen ada di [`hf-gradio/README.md`](./hf-gradio/README.md); adapter tersebut bukan jaminan uptime 24/7.

1. Buat Space baru di Hugging Face dengan SDK **Docker** (gunakan Private jika tidak ingin URL Space terlihat publik).
2. Upload seluruh isi folder `backend/` ke repository Space tersebut (pastikan `Dockerfile`, `package.json`, `README.md`, dan `src/` berada di root repo Space).
3. Di menu **Settings > Variables and secrets** pada Space:
   - Jalankan `npm run hash-password` dari folder `backend`, lalu tambahkan hasilnya sebagai **Secret** `ADMIN_PASSWORD_HASH`.
   - Tambahkan **Variable** `CORS_ORIGIN` berisi URL Vercel Anda (misal `https://wa-bot-kamu.vercel.app`).
4. Tunggu hingga build Docker selesai dan status Space menjadi **Running**.

> Pada hardware gratis, Hugging Face Spaces dapat mengalami *sleep* saat tidak digunakan, dan filesystem sementara dapat mereset folder `auth_info` setelah restart/rebuild. Karena itu, deployment ini tidak menjamin sesi WhatsApp persisten atau uptime 24/7.

> **Konfigurasi password:** Secret Hugging Face wajib bernama persis `ADMIN_PASSWORD_HASH` dan berisi hash scrypt hasil `npm run hash-password`—bukan password dashboard biasa. `CORS_ORIGIN` harus berisi origin frontend yang tepat.

---

## 4. Deploy Frontend ke Vercel
1. Import repository ke Vercel dan atur **Root Directory** ke `frontend`.
2. Framework Preset akan otomatis terdeteksi sebagai **Vite** (`npm run build`, output `dist`). Klik **Deploy**.
3. Buka URL Vercel Anda, masukkan URL Space Hugging Face (`https://username-spacename.hf.space`) dan password dashboard aslinya, lalu klik **Hubungkan Panel**.
4. Pilih tab **QR Code** atau **Kode Verifikasi (Pairing)** untuk menautkan WhatsApp Anda.
