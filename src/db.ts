import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";

mkdirSync("data", { recursive: true });
export const db = new Database("data/curator.db");
db.run(`CREATE TABLE IF NOT EXISTS articles (
  url TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL, -- baseline | skipped | added | error
  reason TEXT,
  summary TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.run(`CREATE TABLE IF NOT EXISTS sources (
  url TEXT PRIMARY KEY,
  initialized_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

db.run(`CREATE TABLE IF NOT EXISTS feedback (
  url TEXT PRIMARY KEY,
  kind TEXT NOT NULL, -- recommend | reject | star
  title TEXT,
  gist TEXT,
  action TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.run(`CREATE TABLE IF NOT EXISTS learned (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, -- topic | exclude
  text TEXT NOT NULL,
  source_url TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

export type Learned = { id: number; kind: "topic" | "exclude"; text: string };
export const learnedItems = (kind: "topic" | "exclude") =>
  db.query("SELECT id, kind, text FROM learned WHERE active = 1 AND kind = ? ORDER BY id").all(kind) as Learned[];
export const addLearned = (kind: string, text: string, sourceUrl: string) =>
  db.query("INSERT INTO learned (kind, text, source_url) VALUES (?, ?, ?)").run(kind, text, sourceUrl);
export const reviseLearned = (id: number, text: string) =>
  db.query("UPDATE learned SET text = ?, updated_at = datetime('now') WHERE id = ? AND active = 1").run(text, id);

export const hasFeedback = (url: string) =>
  !!db.query("SELECT 1 FROM feedback WHERE url = ?").get(url);
export const recordFeedback = (
  a: { url: string; title: string },
  kind: string,
  gist?: string,
  action?: string,
) =>
  db
    .query("INSERT OR REPLACE INTO feedback (url, kind, title, gist, action) VALUES (?, ?, ?, ?, ?)")
    .run(a.url, kind, a.title, gist ?? null, action ?? null);
/** Most recent examples for few-shot prompting. positive = recommend/star, negative = reject. */
export const recentExamples = (positive: boolean, limit = 8) =>
  db
    .query(
      `SELECT title, gist FROM feedback WHERE kind ${positive ? "!=" : "="} 'reject'
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(limit) as { title: string; gist: string | null }[];

export const isSourceInitialized = (url: string) =>
  !!db.query("SELECT 1 FROM sources WHERE url = ?").get(url);
export const markSourceInitialized = (url: string) =>
  db.query("INSERT OR IGNORE INTO sources (url) VALUES (?)").run(url);
export const isSeen = (url: string) =>
  !!db.query("SELECT 1 FROM articles WHERE url = ?").get(url);
export const record = (
  a: { url: string; source: string; title: string },
  status: string,
  reason?: string,
  summary?: string,
) =>
  db
    .query(
      `INSERT OR REPLACE INTO articles (url, source, title, status, reason, summary)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(a.url, a.source, a.title, status, reason ?? null, summary ?? null);
