import Database from 'better-sqlite3';

const fichier = new URL('../../data/sessions.db', import.meta.url);

const db = new Database(fichier.pathname);

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    tokenHash TEXT PRIMARY KEY,
    discordId TEXT NOT NULL,
    expiresAt INTEGER NOT NULL
  )
`);

export default db;