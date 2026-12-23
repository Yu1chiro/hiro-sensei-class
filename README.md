# Hiro Sensei Class — Exam Web App

Web app ujian untuk kelas Hiro Sensei. Stack: HTML + Tailwind CDN + JavaScript,
Express.js, Neon PostgreSQL, Quill JS (rich editor soal), Font Awesome.
Auth admin: PIN 6 digit + JWT (httpOnly cookie). Tanpa CORS, tanpa Helmet
(penggunaan pribadi, satu origin).

## Struktur

```
hiro-sensei-class/
├── public/
│   ├── index.html      # "/"          daftar deck soal
│   ├── quiz.html       # "/quiz"      identitas → ujian anti-cheat → hasil + sertifikat
│   ├── signin.html     # "/signin"    PIN admin 6 digit
│   └── dashboard.html  # "/dashboard" kelola deck, soal (Quill), hasil murid
├── .gitignore
├── .env.example
├── package.json
├── schema.sql
└── server.js
```

Setiap halaman adalah satu file HTML dengan JavaScript di dalamnya, dan
berperilaku seperti SPA (ganti view/tab tanpa reload):
- `quiz.html`: identitas → ujian → hasil/sertifikat.
- `dashboard.html`: tab Deck / Soal / Hasil Murid.

## Cara jalan

```bash
npm install
cp .env.example .env   # lalu isi nilainya
npm start              # atau: npm run dev
```

Buka http://localhost:3000

## .env

```
PORT=3000
DATABASE_URL=postgresql://user:password@ep-xxxx.aws.neon.tech/neondb?sslmode=require
ADMIN_PIN=123456
JWT_SECRET=string-acak-minimal-32-karakter
NODE_ENV=development
```

Tidak ada `APP_NAME`. Tabel dibuat otomatis saat server start
(`CREATE TABLE IF NOT EXISTS`); `schema.sql` hanya referensi / untuk
dijalankan manual di Neon SQL Editor.

## Logo sertifikat

Taruh dua logo kamu di folder `public/` dengan nama persis:

- `public/logo-left.png`
- `public/logo-right.png`

Logo tampil di kiri dan kanan sertifikat. Bila file belum ada, sertifikat
tetap tampil dengan ikon pengganti 🌸 / 🎌.

## Alur

1. Admin sign in di `/signin` (PIN 6 digit) → JWT disimpan sebagai cookie
   httpOnly 12 jam. `/dashboard` dan semua `/api/admin/*` dilindungi
   middleware; belum login akan dilempar ke `/signin`.
2. Di dashboard: buat deck (judul, deskripsi, standar kelulusan, terbit/draft),
   lalu buat soal pilihan ganda — isi soal pakai Quill, pilihan A–D, tandai
   jawaban benar, isi feedback, atur bobot poin per soal secara fleksibel,
   dan urutan tampil.
3. Murid membuka `/`, memilih deck, lalu di `/quiz` wajib mengisi
   **Nama** dan **Pertemuan Hari Ini** sebelum mulai.
4. Standar kelulusan diatur per deck (default 70 — contoh: lulus bila
   skor ≥ 70 dari total 80 poin). Penilaian dilakukan di server, jadi
   kunci jawaban tidak pernah dikirim ke browser murid.
5. Bila lulus, tampil sertifikat berisi nama murid, dua logo, dan stempel
   **合格 PASSED**. Sertifikat bisa diunduh sebagai PNG atau JPG.
6. Hasil semua murid (nama, pertemuan, skor, lulus/tidak) terlihat di tab
   Hasil Murid pada dashboard.

## Anti-cheat quiz

Selama ujian berjalan:

- Berpindah tab/aplikasi/jendela, atau keluar dari layar penuh →
  layar menghitam, progress dan jawaban direset, murid mulai dari awal.
- Teks soal tidak bisa diseleksi/dicopy; klik kanan, drag, Ctrl+C/X/A/P/S/U,
  dan print diblokir.

Catatan jujur: anti-cheat browser adalah penghalang (deterrent), bukan
keamanan mutlak — murid yang sangat niat tetap bisa mengakali browsernya
sendiri (mis. foto layar pakai HP). Yang benar-benar aman adalah kunci
jawaban, karena penilaian terjadi di server.

## Deploy (Vercel / Railway / Render)

- Set environment variables yang sama seperti `.env`
  (`DATABASE_URL`, `ADMIN_PIN`, `JWT_SECRET`, `NODE_ENV=production`).
- Start command: `node server.js`. Port diambil dari `process.env.PORT`.
- Di production cookie JWT otomatis memakai flag `Secure` (butuh HTTPS).
