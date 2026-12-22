// =============================================================================
// database.js — SQLite backend (drop-in replacement for the old Supabase client)
//
// Exposes the SAME interface the rest of the app imports:
//     const { supabase, initializeDatabase } = require('./database');
// where `supabase` is a Supabase-compatible adapter (see lib/supabase-sqlite.js)
// backed by a local better-sqlite3 database file.
//
// The original Supabase version is preserved at database.supabase.js.bak for
// rollback (`git checkout main` also fully restores the old setup).
// =============================================================================

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const { createClient } = require('./lib/supabase-sqlite');
const { checkPassword } = require('./lib/password-policy');

// ---- Resolve the DB file location ----
// In production (Coolify) set DB_PATH=/app/data/app.db (a PERSISTENT volume).
// Locally it defaults to ./data/app.db.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'app.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// ---- Open the database & set pragmas ----
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL'); // better read/write concurrency for a web app
db.pragma('busy_timeout = 5000'); // wait up to 5s instead of throwing SQLITE_BUSY
db.pragma('synchronous = NORMAL'); // safe with WAL, much faster than FULL
db.pragma('foreign_keys = ON');
db.pragma('cache_size = -16000'); // ~16MB page cache in RAM
db.pragma('mmap_size = 268435456'); // 256MB memory-mapped I/O for fast reads
db.pragma('temp_store = MEMORY'); // keep temp tables/indexes in RAM

// ---- Create tables if they don't exist ----
const schema = fs.readFileSync(path.join(__dirname, 'lib', 'sqlite-schema.sql'), 'utf8');
db.exec(schema);

// ---- Columns added after the first release -------------------------------
// The schema above is all CREATE TABLE IF NOT EXISTS, which does nothing at
// all to a table that already exists — so a database created before a column
// was introduced would never receive it. Adding one is purely additive: every
// existing row simply reads NULL for it, and no existing byte is rewritten.
// Each ADD is skipped when the column is already present, so this is safe to
// run on every single start, forever.
const ADDED_COLUMNS = {
    loadings: {
        weight_filled_by: 'TEXT',
        weight_filled_at: 'TEXT',
        photos_filled_by: 'TEXT',
        photos_filled_at: 'TEXT',
    },
};
for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, type] of Object.entries(cols)) {
        if (!present.has(name)) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
            console.log(`Added column ${table}.${name}`);
        }
    }
}

// ---- The Supabase-compatible adapter ----
const supabase = createClient(db);

// Seed users — ONLY when the users table is EMPTY (a brand-new install). On any
// database that already has users (production, or after the migration) this
// does nothing, so real accounts are never touched.
//
// There is no default password any more. Every account used to fall back to
// "<username>123", and that pattern is in this repository's public history.
// An account is created only when its SEED_<USERNAME>_PASSWORD env var is set
// and passes lib/password-policy.js; the rest are skipped, to be created later
// with: node scripts/set_password.js <username> --create --role <loader|manager>
const SEED_USERS = [
    { username: 'murat', role: 'loader' },
    { username: 'mahmud', role: 'loader' },
    { username: 'manager', role: 'manager' },
    { username: 'pinar', role: 'manager' },
];

async function initializeDatabase() {
    try {
        const { c } = db.prepare('SELECT COUNT(*) AS c FROM users').get();
        if (c === 0) {
            const now = new Date().toISOString();
            const insert = db.prepare(
                'INSERT INTO users (id, username, password, role, created_at) VALUES (?, ?, ?, ?, ?)'
            );
            const prepared = [];
            const skipped = [];
            for (const u of SEED_USERS) {
                const envPass = process.env['SEED_' + u.username.toUpperCase() + '_PASSWORD'];
                const problem = envPass ? checkPassword(u.username, envPass) : 'not set';
                if (problem) {
                    skipped.push(`${u.username} (${problem})`);
                    continue;
                }
                prepared.push([crypto.randomUUID(), u.username, await bcrypt.hash(envPass, 10), u.role, now]);
            }
            const tx = db.transaction((rows) => {
                for (const r of rows) insert.run(...r);
            });
            tx(prepared);
            console.log(`Seeded ${prepared.length} initial users.`);
            if (skipped.length) {
                console.warn(
                    '⚠️  Not created (no acceptable SEED_<USERNAME>_PASSWORD): ' + skipped.join('; ') + '. ' +
                    'Create them with: node scripts/set_password.js <username> --create --role <loader|manager>'
                );
            }
        }
        return true;
    } catch (error) {
        console.error('initializeDatabase error:', error);
        return false;
    }
}

module.exports = { supabase, initializeDatabase, db, DB_PATH };
