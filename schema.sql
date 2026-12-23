-- Hiro Sensei Class — schema Neon PostgreSQL
-- server.js juga menjalankan schema ini otomatis saat start (CREATE TABLE IF NOT EXISTS),
-- jadi file ini untuk referensi / dijalankan manual di Neon SQL Editor bila perlu.

CREATE TABLE IF NOT EXISTS decks (
  id           SERIAL PRIMARY KEY,
  title        VARCHAR(200) NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  pass_score   INTEGER NOT NULL DEFAULT 70 CHECK (pass_score >= 0), -- contoh: lulus bila skor >= 70 dari total 80
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS questions (
  id             SERIAL PRIMARY KEY,
  deck_id        INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  question_html  TEXT NOT NULL,               -- hasil Quill JS (rich text)
  option_a       TEXT NOT NULL,
  option_b       TEXT NOT NULL,
  option_c       TEXT NOT NULL,
  option_d       TEXT NOT NULL,
  correct_option CHAR(1) NOT NULL CHECK (correct_option IN ('A','B','C','D')),
  feedback       TEXT NOT NULL DEFAULT '',    -- penjelasan setelah submit
  points         INTEGER NOT NULL DEFAULT 10 CHECK (points > 0), -- bobot fleksibel per soal
  sort_order     INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS attempts (
  id            SERIAL PRIMARY KEY,
  deck_id       INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  student_name  VARCHAR(120) NOT NULL,
  meeting_label VARCHAR(120) NOT NULL,        -- "Pertemuan hari ini" dari murid
  score         INTEGER NOT NULL,
  total_score   INTEGER NOT NULL,
  passed        BOOLEAN NOT NULL,
  answers       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_questions_deck_order ON questions(deck_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_attempts_deck_created ON attempts(deck_id, created_at DESC);
