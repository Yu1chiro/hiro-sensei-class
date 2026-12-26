require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PIN = String(process.env.ADMIN_PIN || '');
const JWT_SECRET = String(process.env.JWT_SECRET || '');
const COOKIE_NAME = 'hiro_admin_token';
const STUDENT_COOKIE = 'hiro_student_id';
const TIMEZONE = /^[A-Za-z_+\-/]+$/.test(process.env.APP_TIMEZONE || '')
  ? process.env.APP_TIMEZONE
  : 'Asia/Jakarta';
process.env.TZ = TIMEZONE;

if (!process.env.DATABASE_URL) console.warn('[warn] DATABASE_URL belum diisi di .env');
if (!/^\d{6}$/.test(ADMIN_PIN)) console.warn('[warn] ADMIN_PIN harus tepat 6 digit angka');
if (JWT_SECRET.length < 32) console.warn('[warn] JWT_SECRET sebaiknya minimal 32 karakter acak');

// ---------------------------------------------------------------------------
// Database (Neon)
// ---------------------------------------------------------------------------
const needsSsl = /neon\.tech|sslmode=require/i.test(process.env.DATABASE_URL || '');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
  // Catatan: kolom waktu memakai TIMESTAMPTZ (instan absolut), jadi tidak
  // perlu SET TIME ZONE di sesi Neon (pooler-nya transaction mode).
  // Konversi ke WIB dilakukan proses Node lewat process.env.TZ di atas.
});

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS decks (
  id           SERIAL PRIMARY KEY,
  title        VARCHAR(200) NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  pass_score   INTEGER NOT NULL DEFAULT 70 CHECK (pass_score >= 0),
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  access_pin   VARCHAR(20) NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS questions (
  id             SERIAL PRIMARY KEY,
  deck_id        INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  question_html  TEXT NOT NULL,
  option_a       TEXT NOT NULL,
  option_b       TEXT NOT NULL,
  option_c       TEXT NOT NULL,
  option_d       TEXT NOT NULL,
  correct_option CHAR(1) NOT NULL CHECK (correct_option IN ('A','B','C','D')),
  feedback       TEXT NOT NULL DEFAULT '',
  image_url      TEXT NOT NULL DEFAULT '',
  audio_url      TEXT NOT NULL DEFAULT '',
  points         INTEGER NOT NULL DEFAULT 10 CHECK (points > 0),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS attempts (
  id            SERIAL PRIMARY KEY,
  deck_id       INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  student_name  VARCHAR(120) NOT NULL,
  meeting_label VARCHAR(120) NOT NULL,
  score         INTEGER NOT NULL,
  total_score   INTEGER NOT NULL,
  passed        BOOLEAN NOT NULL,
  answers       JSONB NOT NULL DEFAULT '{}'::jsonb,
  student_key   TEXT,
  student_name_norm TEXT,
  fingerprint_hash TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Migrasi DB lama (aman dijalankan berulang)
ALTER TABLE decks ADD COLUMN IF NOT EXISTS access_pin VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE questions ADD COLUMN IF NOT EXISTS image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE questions ADD COLUMN IF NOT EXISTS audio_url TEXT NOT NULL DEFAULT '';
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS student_key TEXT;
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS student_name_norm TEXT;
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS fingerprint_hash TEXT;
UPDATE attempts
   SET student_name_norm = lower(regexp_replace(trim(student_name), '\\s+', ' ', 'g'))
 WHERE student_name_norm IS NULL;

CREATE INDEX IF NOT EXISTS idx_questions_deck_order ON questions(deck_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_attempts_deck_created ON attempts(deck_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attempts_deck_name_norm ON attempts(deck_id, student_name_norm);
CREATE INDEX IF NOT EXISTS idx_attempts_deck_student_key ON attempts(deck_id, student_key);
CREATE INDEX IF NOT EXISTS idx_attempts_deck_fingerprint ON attempts(deck_id, fingerprint_hash);
`;

async function initDb() {
  if (!process.env.DATABASE_URL) return;
  await pool.query(SCHEMA_SQL);
  console.log('[db] schema siap');
}

// ---------------------------------------------------------------------------
// Middleware dasar
// ---------------------------------------------------------------------------
app.use(express.json({ limit: '8mb' })); // cukup untuk upload gambar soal (data URL terkompresi)
app.use(express.urlencoded({ extended: true }));

// Logo sertifikat ditaruh user di public/logo-left.png & public/logo-right.png
// (boleh juga .jpg/.webp — sesuaikan nama file di quiz.html bila beda).
app.use(express.static(path.join(__dirname, 'public'), {
  index: false, // routing halaman diatur manual di bawah
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
  },
}));

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getAdmin(req) {
  try {
    const token = parseCookies(req)[COOKIE_NAME];
    if (!token || !JWT_SECRET) return null;
    const payload = jwt.verify(token, JWT_SECRET);
    return payload && payload.role === 'admin' ? payload : null;
  } catch {
    return null;
  }
}

/** Proteksi halaman /dashboard: belum login -> lempar ke /signin */
function requireAdminPage(req, res, next) {
  if (getAdmin(req)) return next();
  return res.redirect('/signin');
}

/** Proteksi API admin: belum login -> 401 JSON */
function requireAdminApi(req, res, next) {
  if (getAdmin(req)) return next();
  return res.status(401).json({ success: false, message: 'Sesi admin tidak valid. Silakan sign in lagi.' });
}

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function cleanText(value, max = 5000) {
  return String(value ?? '').trim().slice(0, max);
}

/** Soal dari Quill hanya dibuat admin; tetap buang script/iframe/event handler. */
function cleanRichHtml(html) {
  return String(html ?? '')
    .replace(/<\s*(script|iframe|object|embed|form|link|meta)[\s\S]*?(?:<\/\s*\1\s*>|\/>)/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/href\s*=\s*(["'])\s*javascript:[\s\S]*?\1/gi, 'href="#"')
    .trim()
    .slice(0, 50000);
}

function isEmptyRichHtml(html) {
  return !html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim();
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function cleanDeckPin(value) {
  const pin = String(value ?? '').trim();
  if (!pin) return '';
  if (pin.length < 4 || pin.length > 20 || /\s/.test(pin)) {
    throw Object.assign(new Error('PIN deck harus 4–20 karakter tanpa spasi.'), { status: 400 });
  }
  return pin;
}

function deckPayload(body) {
  const title = cleanText(body.title, 200);
  const description = cleanText(body.description, 2000);
  const passScore = Number.parseInt(body.pass_score ?? body.passScore ?? 70, 10);
  const isPublished = body.is_published ?? body.isPublished ?? true;
  const accessPin = cleanDeckPin(body.access_pin ?? body.accessPin ?? '');
  if (!title) throw Object.assign(new Error('Judul deck wajib diisi.'), { status: 400 });
  if (!Number.isInteger(passScore) || passScore < 0) {
    throw Object.assign(new Error('Standar kelulusan harus angka 0 atau lebih.'), { status: 400 });
  }
  return { title, description, passScore, isPublished: Boolean(isPublished), accessPin };
}


/**
 * Gambar soal: hasil upload dari dashboard berupa data URL terkompresi
 * (JPEG/WebP/PNG/GIF), atau URL http(s) bila admin mengisi manual.
 * Disimpan di kolom image_url — tanpa storage eksternal, arsitektur tetap sama.
 */
function cleanMediaImage(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(raw)) {
    if (raw.length > 3_000_000) {
      throw Object.assign(new Error('Gambar terlalu besar. Pakai gambar di bawah 2 MB ya.'), { status: 400 });
    }
    return raw.replace(/\s+/g, '');
  }
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return raw.slice(0, 2000);
  } catch { /* bukan URL valid */ }
  throw Object.assign(new Error('Gambar soal tidak valid. Upload file gambar PNG/JPG/WebP/GIF.'), { status: 400 });
}

/** Audio choukai: URL file audio langsung (MP3/M4A/OGG/WAV), boleh ada query string. */
function cleanMediaAudio(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if ((url.protocol === 'http:' || url.protocol === 'https:')
        && /\.(mp3|m4a|ogg|wav)$/i.test(url.pathname)) {
      return raw.slice(0, 2000);
    }
  } catch { /* bukan URL valid */ }
  throw Object.assign(new Error('URL audio harus link langsung file .mp3 (atau .m4a/.ogg/.wav), contoh: https://.../choukai.mp3'), { status: 400 });
}

function questionPayload(body) {
  const questionHtml = cleanRichHtml(body.question_html ?? body.questionHtml);
  const options = {
    A: cleanText(body.option_a ?? body.optionA, 2000),
    B: cleanText(body.option_b ?? body.optionB, 2000),
    C: cleanText(body.option_c ?? body.optionC, 2000),
    D: cleanText(body.option_d ?? body.optionD, 2000),
  };
  const correctOption = cleanText(body.correct_option ?? body.correctOption, 1).toUpperCase();
  const feedback = cleanText(body.feedback, 5000);
  const imageUrl = cleanMediaImage(body.image_url ?? body.imageUrl);
  const audioUrl = cleanMediaAudio(body.audio_url ?? body.audioUrl);
  const points = Number.parseInt(body.points ?? 10, 10);
  // Urutan soal TIDAK diatur admin: server yang menetapkan otomatis 1, 2, 3, ...

  if (isEmptyRichHtml(questionHtml)) throw Object.assign(new Error('Isi soal wajib diisi.'), { status: 400 });
  for (const key of ['A', 'B', 'C', 'D']) {
    if (!options[key]) throw Object.assign(new Error(`Pilihan ${key} wajib diisi.`), { status: 400 });
  }
  if (!['A', 'B', 'C', 'D'].includes(correctOption)) {
    throw Object.assign(new Error('Tandai satu jawaban benar (A/B/C/D).'), { status: 400 });
  }
  if (!Number.isInteger(points) || points <= 0) {
    throw Object.assign(new Error('Bobot poin harus angka lebih dari 0.'), { status: 400 });
  }
  return {
    questionHtml,
    options,
    correctOption,
    feedback,
    imageUrl,
    audioUrl,
    points,
  };
}

/** Rapikan urutan soal satu deck menjadi 1, 2, 3, ... mengikuti urutan tampil saat ini. */
async function resequenceQuestions(deckId) {
  const { rows } = await pool.query(
    'SELECT id, sort_order FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC',
    [deckId]
  );
  for (let i = 0; i < rows.length; i++) {
    const urutan = i + 1;
    if (rows[i].sort_order !== urutan) {
      await pool.query('UPDATE questions SET sort_order = $1 WHERE id = $2', [urutan, rows[i].id]);
    }
  }
}

const DECK_SELECT = `
  SELECT d.id, d.title, d.description, d.pass_score, d.is_published,
         (COALESCE(d.access_pin, '') <> '') AS is_protected,
         d.created_at, d.updated_at,
         COUNT(q.id)::int AS question_count,
         COALESCE(SUM(q.points), 0)::int AS total_points
  FROM decks d
  LEFT JOIN questions q ON q.deck_id = d.id
`;

const DECK_ADMIN_SELECT = `
  SELECT d.id, d.title, d.description, d.pass_score, d.is_published,
         d.access_pin,
         (COALESCE(d.access_pin, '') <> '') AS is_protected,
         d.created_at, d.updated_at,
         COUNT(q.id)::int AS question_count,
         COALESCE(SUM(q.points), 0)::int AS total_points
  FROM decks d
  LEFT JOIN questions q ON q.deck_id = d.id
`;

// ---------------------------------------------------------------------------
// View routes (const route view)
// ---------------------------------------------------------------------------
const view = (file) => (req, res) => res.sendFile(path.join(__dirname, 'public', file));

app.get('/', view('index.html'));
app.get('/quiz', view('quiz.html'));
app.get('/check-results-student', view('check-results-student.html'));
app.get('/signin', (req, res) => {
  if (getAdmin(req)) return res.redirect('/dashboard');
  return view('signin.html')(req, res);
});
app.get('/dashboard', requireAdminPage, view('dashboard.html'));

// ---------------------------------------------------------------------------
// Auth admin (PIN 6 digit -> JWT httpOnly cookie)
// ---------------------------------------------------------------------------
app.post('/api/auth/signin', (req, res) => {
  const pin = cleanText(req.body.pin, 6);
  if (!/^\d{6}$/.test(pin)) {
    return res.status(400).json({ success: false, message: 'PIN harus tepat 6 digit angka.' });
  }
  if (!ADMIN_PIN || !JWT_SECRET) {
    return res.status(500).json({ success: false, message: 'ADMIN_PIN / JWT_SECRET belum diatur di .env.' });
  }
  if (!timingSafeEqualStr(pin, ADMIN_PIN)) {
    return res.status(401).json({ success: false, message: 'PIN salah.' });
  }
  const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
  res.setHeader('Set-Cookie', [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${12 * 60 * 60}`,
    process.env.NODE_ENV === 'production' ? 'Secure' : '',
  ].filter(Boolean).join('; '));
  return res.json({ success: true, message: 'Sign in berhasil.' });
});

app.post('/api/auth/signout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  res.json({ success: true, message: 'Sudah sign out.' });
});

app.get('/api/auth/me', (req, res) => {
  res.json({ success: true, admin: Boolean(getAdmin(req)) });
});


// ---------------------------------------------------------------------------
// Aturan sekali take per deck:
// satu murid hanya boleh submit SATU kali untuk deck yang sama.
// Identitas murid dicek dari TIGA lapis, salah satu cocok = sudah pernah take:
//   1. nama ternormalisasi (trim, spasi diringkas, lowercase),
//   2. unique ID perangkat (UUID persisten dari browser murid + cookie
//      httpOnly hiro_student_id sebagai cadangan),
//   3. fingerprint perangkat (hash dari sinyal browser/perangkat yang
//      dikirim quiz.html, disimpan sebagai hash SHA-256 ber-pepper).
// Jadi murid yang retake dengan mengganti nama tetap tertahan selama
// perangkat/browser-nya sama, walau cookie dan localStorage dibersihkan,
// karena fingerprint-nya tetap sama.
// Retake hanya terbuka lagi bila admin menghapus hasil murid di dashboard.
// Catatan jujur: ganti perangkat/browser lain bisa mengubah fingerprint,
// dan sebaliknya perangkat bersama (mis. laptop kelas dipakai bergantian)
// bisa menahan murid lain di deck yang sama — admin hapus hasil untuk membuka.
// ---------------------------------------------------------------------------
function normalizeStudentName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getOrCreateStudentKey(req, res) {
  // Unique ID persisten dari browser murid (localStorage) diprioritaskan,
  // cookie httpOnly jadi cadangan kalau localStorage dibersihkan.
  const fromClient = cleanText(req.body?.device_id ?? req.body?.deviceId, 80);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fromClient)) {
    return fromClient.toLowerCase();
  }
  const existing = parseCookies(req)[STUDENT_COOKIE];
  if (existing && /^[A-Za-z0-9-]{16,80}$/.test(existing)) return existing;
  const key = crypto.randomUUID();
  res.cookie(STUDENT_COOKIE, key, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 24 * 365, // 1 tahun
    path: '/',
  });
  return key;
}

/** Fingerprint mentah dari browser tidak disimpan apa adanya: hash + pepper. */
function getFingerprintHash(req) {
  const raw = cleanText(req.body?.device_fingerprint ?? req.body?.deviceFingerprint, 512);
  if (!/^[A-Za-z0-9._-]{16,512}$/.test(raw)) return null;
  return crypto.createHash('sha256').update(`${JWT_SECRET}:${raw}`).digest('hex');
}

async function findExistingAttempt(client, deckId, studentNameNorm, studentKey, fingerprintHash) {
  const { rows } = await client.query(
    `SELECT id, student_name, meeting_label, score, total_score, passed, created_at
       FROM attempts
      WHERE deck_id = $1
        AND (
          student_name_norm = $2
          OR (student_key IS NOT NULL AND student_key = $3)
          OR ($4::text IS NOT NULL AND fingerprint_hash IS NOT NULL AND fingerprint_hash = $4)
        )
      ORDER BY created_at ASC
      LIMIT 1`,
    [deckId, studentNameNorm, studentKey, fingerprintHash]
  );
  return rows[0] || null;
}

function alreadyTakenPayload(attempt) {
  return {
    success: false,
    code: 'ALREADY_TAKEN',
    message: 'Kamu sudah pernah mengerjakan deck ini. Ujian hanya bisa diambil satu kali per deck. Kalau Sensei mengizinkan retake, admin harus menghapus hasilmu dulu di dashboard.',
    data: {
      already_taken: true,
      attempt_id: attempt.id,
      student_name: attempt.student_name,
      meeting_label: attempt.meeting_label,
      score: attempt.score,
      total_score: attempt.total_score,
      passed: attempt.passed,
      created_at: attempt.created_at,
    },
  };
}

// ---------------------------------------------------------------------------
// API publik (murid)
// ---------------------------------------------------------------------------
app.get('/api/decks', asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `${DECK_SELECT} WHERE d.is_published = TRUE GROUP BY d.id, d.title, d.description, d.pass_score, d.is_published, d.access_pin, d.created_at, d.updated_at ORDER BY d.created_at DESC`
  );
  res.json({ success: true, data: rows });
}));

/**
 * Soal untuk dikerjakan: kunci jawaban & feedback TIDAK dikirim ke browser.
 * Bila deck diproteksi PIN, soal baru dikirim lewat POST /api/decks/:id/unlock.
 */
app.get('/api/decks/:id/quiz', asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(deckId)) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const deckRes = await pool.query(
    `${DECK_ADMIN_SELECT} WHERE d.id = $1 AND d.is_published = TRUE GROUP BY d.id, d.title, d.description, d.pass_score, d.is_published, d.access_pin, d.created_at, d.updated_at`,
    [deckId]
  );
  if (!deckRes.rows.length) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const { access_pin: rawDeckPin, ...publicDeck } = deckRes.rows[0];
  const deckPin = String(rawDeckPin || '').trim();

  if (deckPin) {
    return res.json({
      success: true,
      data: { deck: publicDeck, questions: [], pin_required: true },
    });
  }

  const qRes = await pool.query(
    `SELECT id, question_html, option_a, option_b, option_c, option_d, image_url, audio_url, points, sort_order
     FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC`,
    [deckId]
  );
  return res.json({
    success: true,
    data: { deck: publicDeck, questions: qRes.rows, pin_required: false },
  });
}));

/** Verifikasi PIN deck & kirim soal (dipanggil dari popup PIN di quiz.html). */
app.post('/api/decks/:id/unlock', asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(deckId)) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const deckRes = await pool.query(
    `${DECK_ADMIN_SELECT} WHERE d.id = $1 AND d.is_published = TRUE GROUP BY d.id, d.title, d.description, d.pass_score, d.is_published, d.access_pin, d.created_at, d.updated_at`,
    [deckId]
  );
  if (!deckRes.rows.length) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const { access_pin: rawDeckPin, ...publicDeck } = deckRes.rows[0];
  const deckPin = String(rawDeckPin || '').trim();

  if (deckPin) {
    const inputPin = String(req.body?.access_pin ?? req.body?.accessPin ?? '').trim();
    if (!inputPin) {
      return res.status(403).json({
        success: false,
        code: 'PIN_REQUIRED',
        message: 'PIN deck wajib diisi dulu ya.',
      });
    }
    if (!timingSafeEqualStr(inputPin, deckPin)) {
      return res.status(403).json({
        success: false,
        code: 'INVALID_PIN',
        message: 'PIN deck salah. Pastikan PIN dari Sensei benar ya.',
      });
    }
  }

  const qRes = await pool.query(
    `SELECT id, question_html, option_a, option_b, option_c, option_d, image_url, audio_url, points, sort_order
     FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC`,
    [deckId]
  );
  return res.json({ success: true, data: { deck: publicDeck, questions: qRes.rows } });
}));


/** Cek sebelum mulai: validasi PIN (jika deck diproteksi) + cek sudah pernah take. */
app.post('/api/decks/:id/check-attempt', asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.params.id, 10);
  const studentName = cleanText(req.body.student_name ?? req.body.studentName, 120);
  if (!studentName) return res.status(400).json({ success: false, message: 'Nama wajib diisi.' });

  const deckRes = await pool.query(
    'SELECT id, access_pin FROM decks WHERE id = $1 AND is_published = TRUE',
    [deckId]
  );
  if (!deckRes.rows.length) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const deckPin = String(deckRes.rows[0].access_pin || '').trim();

  if (deckPin) {
    const inputPin = String(req.body.access_pin ?? req.body.accessPin ?? '').trim();
    if (!inputPin) {
      return res.status(403).json({
        success: false,
        code: 'PIN_REQUIRED',
        message: 'Deck ini dilindungi PIN. Masukkan PIN dari Sensei dulu ya.',
      });
    }
    if (!timingSafeEqualStr(inputPin, deckPin)) {
      return res.status(403).json({
        success: false,
        code: 'INVALID_PIN',
        message: 'PIN deck salah atau sudah diubah oleh Sensei.',
      });
    }
  }

  const studentKey = getOrCreateStudentKey(req, res);
  const fingerprintHash = getFingerprintHash(req);
  const existing = await findExistingAttempt(
    pool, deckId, normalizeStudentName(studentName), studentKey, fingerprintHash);
  if (existing) return res.status(409).json(alreadyTakenPayload(existing));
  return res.json({ success: true, data: { already_taken: false } });
}));


/**
 * Cek hasil ujian murid: cukup nama + deck.
 * Untuk murid yang browsernya tertutup setelah ujian / lupa unduh sertifikat.
 * Nama dicocokkan ternormalisasi (huruf besar/kecil & spasi berlebih dianggap
 * sama), tapi ejaannya harus sama persis seperti saat ujian.
 * Catatan: siapa pun yang tahu nama persis murid + deck-nya bisa melihat hasil
 * ini — itu konsekuensi akses tanpa akun, sesuai permintaan penggunaan pribadi.
 */
app.post('/api/check-result', asyncRoute(async (req, res) => {
  const studentName = cleanText(req.body.student_name ?? req.body.studentName, 120);
  const deckId = Number.parseInt(req.body.deck_id ?? req.body.deckId, 10);
  if (!studentName) return res.status(400).json({ success: false, message: 'Nama wajib diisi.' });
  if (!Number.isInteger(deckId)) return res.status(400).json({ success: false, message: 'Pilih deck soalnya dulu ya.' });

  const attemptRes = await pool.query(
    `SELECT a.id, a.student_name, a.meeting_label, a.score, a.total_score, a.passed,
            a.answers, a.created_at, d.title AS deck_title, d.pass_score
       FROM attempts a JOIN decks d ON d.id = a.deck_id
      WHERE a.deck_id = $1 AND a.student_name_norm = $2
      ORDER BY a.created_at DESC
      LIMIT 1`,
    [deckId, normalizeStudentName(studentName)]
  );
  if (!attemptRes.rows.length) {
    return res.status(404).json({
      success: false,
      code: 'RESULT_NOT_FOUND',
      message: 'Tidak ada hasil atas nama itu di deck ini. Periksa lagi ejaan namamu — harus sama persis seperti saat ujian — dan pastikan deck-nya benar. Kalau tetap tidak ketemu, tanya Sensei ya.',
    });
  }
  const attempt = attemptRes.rows[0];
  const answers = (attempt.answers && typeof attempt.answers === 'object') ? attempt.answers : {};

  const qRes = await pool.query(
    `SELECT id, question_html, option_a, option_b, option_c, option_d,
            correct_option, feedback, image_url, audio_url, points
       FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC`,
    [deckId]
  );
  const results = qRes.rows.map((q) => {
    const picked = cleanText(answers[q.id] ?? answers[String(q.id)], 1).toUpperCase() || null;
    const isCorrect = picked === q.correct_option;
    return {
      question_id: q.id,
      picked,
      correct_option: q.correct_option,
      is_correct: isCorrect,
      feedback: q.feedback,
      points: q.points,
      earned: isCorrect ? q.points : 0,
    };
  });

  return res.json({
    success: true,
    data: {
      attempt_id: attempt.id,
      created_at: attempt.created_at,
      student_name: attempt.student_name,
      meeting_label: attempt.meeting_label,
      deck_title: attempt.deck_title,
      score: attempt.score,
      total_score: attempt.total_score,
      pass_score: attempt.pass_score,
      passed: attempt.passed,
      questions: qRes.rows.map(({ correct_option, feedback, ...q }) => q),
      results,
    },
  });
}));

/** Penilaian di server: murid tidak bisa mengintip kunci dari network tab. */
app.post('/api/decks/:id/submit', asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.params.id, 10);
  const studentName = cleanText(req.body.student_name ?? req.body.studentName, 120);
  const meetingLabel = cleanText(req.body.meeting_label ?? req.body.meetingLabel, 120);
  const answers = (req.body.answers && typeof req.body.answers === 'object') ? req.body.answers : {};

  if (!studentName) return res.status(400).json({ success: false, message: 'Nama wajib diisi.' });
  if (!meetingLabel) return res.status(400).json({ success: false, message: 'Pertemuan hari ini wajib diisi.' });

  const deckRes = await pool.query(
    'SELECT * FROM decks WHERE id = $1 AND is_published = TRUE',
    [deckId]
  );
  if (!deckRes.rows.length) {
    return res.status(404).json({ success: false, message: 'Deck tidak ditemukan / belum diterbitkan.' });
  }
  const deck = deckRes.rows[0];
  const deckPin = String(deck.access_pin || '').trim();

  if (deckPin) {
    const inputPin = String(req.body.access_pin ?? req.body.accessPin ?? '').trim();
    if (!inputPin || !timingSafeEqualStr(inputPin, deckPin)) {
      return res.status(403).json({
        success: false,
        code: 'INVALID_PIN',
        message: 'PIN deck tidak valid atau sudah diubah oleh Sensei. Masukkan PIN terbaru untuk mengirim jawaban.',
      });
    }
  }

  const qRes = await pool.query(
    `SELECT id, correct_option, feedback, points
     FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC`,
    [deckId]
  );
  if (!qRes.rows.length) {
    return res.status(400).json({ success: false, message: 'Deck ini belum punya soal.' });
  }

  let score = 0;
  let totalScore = 0;
  const results = qRes.rows.map((q) => {
    const picked = cleanText(answers[q.id] ?? answers[String(q.id)], 1).toUpperCase() || null;
    const isCorrect = picked === q.correct_option;
    totalScore += q.points;
    if (isCorrect) score += q.points;
    return {
      question_id: q.id,
      picked,
      correct_option: q.correct_option,
      is_correct: isCorrect,
      feedback: q.feedback,
      points: q.points,
      earned: isCorrect ? q.points : 0,
    };
  });

  // Standar kelulusan per deck (default 70). Contoh: total 80, pass_score 70.
  const passed = score >= deck.pass_score;

  // Sekali take per deck, ditegakkan di server (bukan cuma di UI):
  // transaksi + advisory lock supaya dua submit bersamaan tidak dua-duanya lolos.
  const studentKey = getOrCreateStudentKey(req, res);
  const studentNameNorm = normalizeStudentName(studentName);
  const fingerprintHash = getFingerprintHash(req);
  const client = await pool.connect();
  let saved;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`attempt:${deckId}:name:${studentNameNorm}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`attempt:${deckId}:key:${studentKey}`]);
    if (fingerprintHash) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`attempt:${deckId}:fp:${fingerprintHash}`]);
    }

    const existing = await findExistingAttempt(
      client, deckId, studentNameNorm, studentKey, fingerprintHash);
    if (existing) {
      await client.query('ROLLBACK');
      return res.status(409).json(alreadyTakenPayload(existing));
    }

    saved = await client.query(
      `INSERT INTO attempts (deck_id, student_name, meeting_label, score, total_score, passed, answers, student_key, student_name_norm, fingerprint_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10) RETURNING id, created_at`,
      [deckId, studentName, meetingLabel, score, totalScore, passed, JSON.stringify(answers), studentKey, studentNameNorm, fingerprintHash]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return res.json({
    success: true,
    data: {
      attempt_id: saved.rows[0].id,
      created_at: saved.rows[0].created_at,
      student_name: studentName,
      meeting_label: meetingLabel,
      deck_title: deck.title,
      score,
      total_score: totalScore,
      pass_score: deck.pass_score,
      passed,
      results,
    },
  });
}));

// ---------------------------------------------------------------------------
// API admin (semua di bawah requireAdminApi)
// ---------------------------------------------------------------------------
app.get('/api/admin/decks', requireAdminApi, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `${DECK_ADMIN_SELECT} GROUP BY d.id, d.title, d.description, d.pass_score, d.is_published, d.access_pin, d.created_at, d.updated_at ORDER BY d.created_at DESC`
  );
  res.json({ success: true, data: rows });
}));

app.post('/api/admin/decks', requireAdminApi, asyncRoute(async (req, res) => {
  const d = deckPayload(req.body);
  const { rows } = await pool.query(
    `INSERT INTO decks (title, description, pass_score, is_published, access_pin)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *, (COALESCE(access_pin, '') <> '') AS is_protected`,
    [d.title, d.description, d.passScore, d.isPublished, d.accessPin]
  );
  res.status(201).json({ success: true, message: 'Deck berhasil dibuat.', data: rows[0] });
}));

app.put('/api/admin/decks/:id', requireAdminApi, asyncRoute(async (req, res) => {
  const d = deckPayload(req.body);
  const { rows } = await pool.query(
    `UPDATE decks SET title = $1, description = $2, pass_score = $3,
            is_published = $4, access_pin = $5, updated_at = NOW()
     WHERE id = $6
     RETURNING *, (COALESCE(access_pin, '') <> '') AS is_protected`,
    [d.title, d.description, d.passScore, d.isPublished, d.accessPin, Number.parseInt(req.params.id, 10)]
  );
  if (!rows.length) return res.status(404).json({ success: false, message: 'Deck tidak ditemukan.' });
  return res.json({ success: true, message: 'Deck berhasil diperbarui.', data: rows[0] });
}));

app.delete('/api/admin/decks/:id', requireAdminApi, asyncRoute(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM decks WHERE id = $1', [Number.parseInt(req.params.id, 10)]);
  if (!rowCount) return res.status(404).json({ success: false, message: 'Deck tidak ditemukan.' });
  return res.json({ success: true, message: 'Deck dan seluruh soalnya dihapus.' });
}));

app.get('/api/admin/decks/:id/questions', requireAdminApi, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM questions WHERE deck_id = $1 ORDER BY sort_order ASC, id ASC`,
    [Number.parseInt(req.params.id, 10)]
  );
  res.json({ success: true, data: rows });
}));

app.post('/api/admin/decks/:id/questions', requireAdminApi, asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.params.id, 10);
  const deck = await pool.query('SELECT id FROM decks WHERE id = $1', [deckId]);
  if (!deck.rows.length) return res.status(404).json({ success: false, message: 'Deck tidak ditemukan.' });

  const q = questionPayload(req.body);
  // sort_order otomatis: soal baru selalu jadi urutan berikutnya (1, 2, 3, ...).
  const inserted = await pool.query(
    `INSERT INTO questions
       (deck_id, question_html, option_a, option_b, option_c, option_d,
        correct_option, feedback, image_url, audio_url, points, sort_order)
     SELECT $1::int, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text,
            $9::text, $10::text, $11::int,
            COALESCE(MAX(sort_order), 0) + 1
     FROM questions WHERE deck_id = $1
     RETURNING *`,
    [deckId, q.questionHtml, q.options.A, q.options.B, q.options.C, q.options.D,
     q.correctOption, q.feedback, q.imageUrl, q.audioUrl, q.points]
  );
  await resequenceQuestions(deckId);
  const { rows } = await pool.query('SELECT * FROM questions WHERE id = $1', [inserted.rows[0].id]);
  return res.status(201).json({ success: true, message: 'Soal berhasil ditambahkan.', data: rows[0] });
}));

app.put('/api/admin/questions/:id', requireAdminApi, asyncRoute(async (req, res) => {
  const q = questionPayload(req.body);
  const { rows } = await pool.query(
    `UPDATE questions SET question_html = $1, option_a = $2, option_b = $3,
            option_c = $4, option_d = $5, correct_option = $6, feedback = $7,
            image_url = $8, audio_url = $9, points = $10, updated_at = NOW()
     WHERE id = $11 RETURNING *`,
    [q.questionHtml, q.options.A, q.options.B, q.options.C, q.options.D,
     q.correctOption, q.feedback, q.imageUrl, q.audioUrl, q.points,
     Number.parseInt(req.params.id, 10)]
  );
  if (!rows.length) return res.status(404).json({ success: false, message: 'Soal tidak ditemukan.' });
  return res.json({ success: true, message: 'Soal berhasil diperbarui.', data: rows[0] });
}));

app.delete('/api/admin/questions/:id', requireAdminApi, asyncRoute(async (req, res) => {
  const deleted = await pool.query(
    'DELETE FROM questions WHERE id = $1 RETURNING deck_id',
    [Number.parseInt(req.params.id, 10)]
  );
  if (!deleted.rows.length) return res.status(404).json({ success: false, message: 'Soal tidak ditemukan.' });
  await resequenceQuestions(deleted.rows[0].deck_id);
  return res.json({ success: true, message: 'Soal dihapus.' });
}));

app.get('/api/admin/attempts', requireAdminApi, asyncRoute(async (req, res) => {
  const deckId = Number.parseInt(req.query.deck_id, 10);
  const params = [];
  let where = '';
  if (Number.isInteger(deckId)) { params.push(deckId); where = 'WHERE a.deck_id = $1'; }
  const { rows } = await pool.query(
    `SELECT a.*, d.title AS deck_title
     FROM attempts a JOIN decks d ON d.id = a.deck_id
     ${where}
     ORDER BY a.created_at DESC LIMIT 200`,
    params
  );
  res.json({ success: true, data: rows });
}));


/**
 * Hapus hasil murid. Ini satu-satunya jalan membuka retake:
 * setelah baris attempt ini hilang, murid bisa take deck yang sama lagi.
 */
app.delete('/api/admin/attempts/:id', requireAdminApi, asyncRoute(async (req, res) => {
  const found = await pool.query(
    `SELECT a.id, a.student_name, d.title AS deck_title
       FROM attempts a JOIN decks d ON d.id = a.deck_id
      WHERE a.id = $1`,
    [Number.parseInt(req.params.id, 10)]
  );
  if (!found.rows.length) return res.status(404).json({ success: false, message: 'Hasil murid tidak ditemukan.' });
  const row = found.rows[0];
  await pool.query('DELETE FROM attempts WHERE id = $1', [row.id]);
  return res.json({
    success: true,
    message: `Hasil ${row.student_name} di deck "${row.deck_title}" dihapus. Murid sekarang bisa retake deck ini.`,
    data: row,
  });
}));

// ---------------------------------------------------------------------------
// 404 + error handler (selalu JSON untuk /api)
// ---------------------------------------------------------------------------
app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Endpoint tidak ditemukan.' }));
app.use((req, res) => res.status(404).send('404 — halaman tidak ditemukan.'));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  const status = err.status || 500;
  const message = status === 500 ? 'Terjadi kesalahan di server.' : err.message;
  if (req.path.startsWith('/api')) return res.status(status).json({ success: false, message });
  return res.status(status).send(message);
});

// ---------------------------------------------------------------------------
initDb()
  .catch((err) => console.error('[db] gagal init schema:', err.message))
  .finally(() => {
    app.listen(PORT, () => {
      const now = new Date().toLocaleString('id-ID', { timeZone: TIMEZONE, hour12: false });
      console.log(`Hiro Sensei Class jalan di http://localhost:${PORT} | timezone: ${TIMEZONE}${TIMEZONE === 'Asia/Jakarta' ? ' (WIB)' : ''} | sekarang: ${now}`);
    });
  });