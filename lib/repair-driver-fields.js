'use strict';

// =============================================================================
// Repairs driver_name / driver_phone / forklift_operator values that an old
// form bug stored as '["Name","Name"]', '["",""]' or '["[","["]'.
//
//   - a name still inside the value is kept;
//   - '["[","["]' lost its name in the row itself, so the report's own saved
//     versions are searched, newest first;
//   - when no name is left anywhere, the field becomes empty (NULL).
//
// Before anything is written, the whole database is copied next to itself, and
// every original value is also kept in the data_repairs table. If the copy
// fails, nothing is changed. Saved versions are history and are never touched.
// Once the data is clean this finds nothing and does nothing.
// =============================================================================

const fs = require('fs');
const path = require('path');

const COLUMNS = ['driver_name', 'driver_phone', 'forklift_operator'];

// The strings inside a garbled value, or null when the value is normal text.
function garbledParts(value) {
    if (Array.isArray(value)) return value.map(String);
    if (typeof value !== 'string' || !value.startsWith('[')) return null;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) && parsed.every((p) => typeof p === 'string') ? parsed : null;
    } catch (e) {
        return null;
    }
}

const isRealText = (text) => text.trim() !== '' && !/^[\s[\]",]*$/.test(text);

/** { done: true, text } when the value settles the question, else { done: false }. */
function readValue(value) {
    const parts = garbledParts(value);
    if (!parts) {
        const text = value == null ? '' : String(value).trim();
        if (text === '') return { done: true, text: null };
        return isRealText(text) ? { done: true, text } : { done: false };
    }
    const name = parts.find(isRealText);
    if (name) return { done: true, text: name.trim() };
    // Both boxes were really empty: there was no name. Brackets mean one was lost.
    if (parts.every((p) => p.trim() === '')) return { done: true, text: null };
    return { done: false };
}

function planRepairs(db) {
    const versions = db.prepare('SELECT data FROM loading_versions WHERE loading_id = ? ORDER BY version_number DESC');
    const plan = [];
    for (const column of COLUMNS) {
        const rows = db.prepare(`SELECT id, ${column} AS value FROM loadings WHERE ${column} LIKE '[%'`).all();
        for (const { id, value } of rows) {
            if (!garbledParts(value)) continue;
            let result = readValue(value);
            let source = 'value';
            if (!result.done) {
                for (const { data } of versions.iterate(id)) {
                    let old;
                    try { old = JSON.parse(data); } catch (e) { continue; }
                    result = readValue(old && old[column]);
                    if (result.done) { source = 'version'; break; }
                }
            }
            plan.push({ id, column, before: value, after: result.done ? result.text : null, source: result.done ? source : 'none' });
        }
    }
    return plan;
}

function repairDriverFields(db, dbPath) {
    try {
        const plan = planRepairs(db);
        if (plan.length === 0) return { repaired: 0 };

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = path.join(path.dirname(dbPath), `before-driver-repair-${stamp}.db`);
        db.prepare('VACUUM INTO ?').run(backup);
        if (!fs.existsSync(backup) || fs.statSync(backup).size === 0) throw new Error('backup copy was not written');

        db.transaction(() => {
            db.exec(`CREATE TABLE IF NOT EXISTS data_repairs (
                loading_id  TEXT NOT NULL,
                column_name TEXT NOT NULL,
                before      TEXT,
                after       TEXT,
                source      TEXT NOT NULL,
                repaired_at TEXT NOT NULL
            )`);
            const log = db.prepare('INSERT INTO data_repairs VALUES (?, ?, ?, ?, ?, ?)');
            const now = new Date().toISOString();
            for (const r of plan) {
                db.prepare(`UPDATE loadings SET ${r.column} = ? WHERE id = ? AND ${r.column} = ?`).run(r.after, r.id, r.before);
                log.run(r.id, r.column, r.before, r.after, r.source, now);
            }
        })();
        const kept = plan.filter((r) => r.after !== null).length;
        console.log(`Driver fields: repaired ${plan.length} values (${kept} names kept). Backup: ${backup}`);
        return { repaired: plan.length, kept, backup };
    } catch (e) {
        // Never keep the app from starting over a clean-up.
        console.error('Driver fields: repair skipped, nothing changed:', e.message);
        return { repaired: 0, error: e.message };
    }
}

module.exports = { repairDriverFields, planRepairs };
