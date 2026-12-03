import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const fichier = new URL('../../data/sessions.db', import.meta.url);

const db = new Database(process.env.SESSIONS_DB_PATH || fileURLToPath(fichier));

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    tokenHash TEXT PRIMARY KEY,
    discordId TEXT NOT NULL,
    username TEXT,
    expiresAt INTEGER NOT NULL
  )
`);

// Les sessions créées avant l’ajout du nom restent valides jusqu’à leur expiration.
if (!db.pragma('table_info(sessions)').some(colonne => colonne.name === 'username')) {
  db.exec('ALTER TABLE sessions ADD COLUMN username TEXT');
}

export default db;
