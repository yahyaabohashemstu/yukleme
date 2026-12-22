'use strict';
// =============================================================================
// Change a user's password — or, only when asked explicitly, create a user.
//
//   node scripts/set_password.js <username>
//   node scripts/set_password.js <username> --create --role <loader|manager>
//
// The new password is typed at a hidden prompt, twice. It never goes on the
// command line (where it would stay in the shell history), is never printed,
// and must pass lib/password-policy.js.
//
// Changing a password logs that user out everywhere: every request checks the
// session against the password it was opened with (see server.js), so any
// browser still holding the old session is sent back to the login page.
//
// Replaces update_loader_credentials.js, which defaulted a missing password to
// "<username>123" and quietly created a NEW account when a name was mistyped.
// This one never guesses: a name that does not exist is an error, not a
// creation, unless --create is given.
//
// Runs against DB_PATH — inside the Coolify container that is the live
// /app/data/app.db (set by the Dockerfile). Locally it is ./data/app.db.
// =============================================================================

const crypto = require('crypto');
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { checkPassword } = require('../lib/password-policy');

function usage(msg) {
    if (msg) console.error(`\n❌ ${msg}\n`);
    console.error('Usage / الاستخدام:');
    console.error('  node scripts/set_password.js <username>');
    console.error('  node scripts/set_password.js <username> --create --role <loader|manager>\n');
    process.exit(1);
}

function parseArgs(argv) {
    const out = { username: null, create: false, role: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--create') out.create = true;
        else if (a === '--role') out.role = argv[++i] || null;
        else if (a.startsWith('--')) usage(`Unknown option: ${a}`);
        else if (out.username === null) out.username = a.trim();
        else usage(`Unexpected argument: ${a}`);
    }
    return out;
}

// Hidden prompt: nothing typed is echoed. Handles backspace, paste and Ctrl+C.
function askHidden(question) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        let value = '';
        process.stdout.write(question);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        const cleanup = () => {
            stdin.removeListener('data', onData);
            stdin.setRawMode(false);
            stdin.pause();
            process.stdout.write('\n');
        };
        function onData(chunk) {
            for (const c of chunk) {
                if (c === '\r' || c === '\n' || c === '\u0004') { cleanup(); resolve(value); return; }
                if (c === '\u0003') { cleanup(); reject(new Error('Cancelled / أُلغي')); return; }
                if (c === '\u007f' || c === '\b') { value = value.slice(0, -1); continue; }
                value += c;
            }
        }
        stdin.on('data', onData);
    });
}

// Without a terminal (input piped in), the two lines are read from stdin.
async function readTwoLines() {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    const lines = [];
    for await (const line of rl) {
        lines.push(line);
        if (lines.length === 2) break;
    }
    rl.close();
    return lines;
}

async function main() {
    const { username, create, role } = parseArgs(process.argv.slice(2));
    if (!username) usage('Give the username. / اكتب اسم المستخدم.');
    if (create && !['loader', 'manager'].includes(role)) {
        usage('--create needs --role loader or --role manager. / مع --create يجب تحديد الدور.');
    }
    if (!create && role) usage('--role is only used together with --create.');

    // Opened only after the arguments are known to be sound.
    const { db, DB_PATH } = require('../database');
    console.log(`Database / قاعدة البيانات: ${DB_PATH}`);

    const user = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(username);

    if (create) {
        const clash = db.prepare('SELECT username FROM users WHERE lower(username) = lower(?)').get(username);
        if (clash) usage(`User "${clash.username}" already exists — nothing created. / المستخدم موجود مسبقًا.`);
        if (!/^[a-z0-9._-]{2,32}$/i.test(username)) {
            usage('Username: 2–32 characters, letters/digits/._- only. / اسم المستخدم: 2 إلى 32 حرفًا لاتينيًا أو رقمًا.');
        }
    } else if (!user) {
        const similar = db.prepare('SELECT username FROM users WHERE lower(username) = lower(?)').all(username);
        const all = db.prepare('SELECT username FROM users ORDER BY username').all().map((r) => r.username);
        if (similar.length) console.error(`Did you mean: ${similar.map((r) => r.username).join(', ')}?`);
        console.error(`Existing users / المستخدمون الموجودون: ${all.join(', ') || '(none)'}`);
        usage(`No user named "${username}" — nothing changed. / لا يوجد مستخدم بهذا الاسم ولم يتغيّر شيء.`);
    }

    let pass1, pass2;
    if (process.stdin.isTTY) {
        pass1 = await askHidden('New password / كلمة المرور الجديدة: ');
        pass2 = await askHidden('Again / أعِدها مرة ثانية: ');
    } else {
        [pass1, pass2] = await readTwoLines();
    }

    if (pass1 !== pass2) usage('The two entries differ — nothing changed. / الإدخالان مختلفان ولم يتغيّر شيء.');
    const problem = checkPassword(username, pass1);
    if (problem) usage(`${problem} Nothing changed. / لم يتغيّر شيء.`);

    const hash = await bcrypt.hash(pass1, 10);

    if (create) {
        db.prepare('INSERT INTO users (id, username, password, role, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(crypto.randomUUID(), username, hash, role, new Date().toISOString());
        console.log(`✅ Created "${username}" (${role}). / تم إنشاء المستخدم.`);
    } else {
        const info = db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, user.id);
        if (info.changes !== 1) usage('The update did not apply — nothing changed.');
        console.log(`✅ Password changed for "${user.username}". Every open session of this user is now logged out.`);
        console.log(`✅ تم تغيير كلمة المرور لـ "${user.username}"، وتم تسجيل خروجه من كل الأجهزة.`);
    }
    db.close();
}

main().catch((e) => {
    console.error(`\n❌ ${e.message}`);
    process.exit(1);
});
