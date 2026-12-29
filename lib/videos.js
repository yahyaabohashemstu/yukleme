'use strict';

// =============================================================================
// Report videos.
//
//   upload   in 4 MB pieces, straight to disk, so a weak connection resumes
//            instead of starting over and nothing large is held in memory;
//   convert  one at a time, at low priority, to 720p H.264 for this server — a
//            smaller video is never enlarged. The original is deleted once it
//            is both converted and sent;
//   send     the original to Telegram as a file, right below its report;
//   delete   30 days later, unless a manager chose to keep the video. The
//            small still picture stays, so the report keeps saying that a
//            video existed.
//
// A video Telegram has not received yet is not deleted on its 30th day: the
// server's copy would be the only one. It is retried, and kept at most 30 days
// more. Everything is driven by the loading_videos table, so a restart at any
// point simply carries on.
//
// Originals wait in a folder beside the database, never under /uploads, which
// is served to browsers.
// =============================================================================

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const CHUNK = 4 * MB;
const MAX_SIZE = 2000 * MB;            // Telegram's own limit for one file
const MAX_SECONDS = 15 * 60;
const MAX_PER_REPORT = 10;
const MAX_WAITING_PER_USER = 20;     // uploaded, not yet in a saved report
const MIN_FREE_DISK = 2 * 1024 * MB;
const TARGET_BYTES = 44e6;           // size a converted video aims at …
const MIN_KBPS = 1000;               // … unless a long one would turn blurred
const TELEGRAM_LIMIT = 49e6;         // api.telegram.org refuses bot uploads over 50 MB
const WHOLE_TRIES = 3;               // through our own Bot API server, before cutting instead
const KEEP_DAYS = 30;
const LOST_AFTER = 2 * DAY;          // a saved report's upload that stopped moving
const MAX_ATTEMPTS = 3;
const CONVERT_TIMEOUT = 90 * 60 * 1000;

const later = (ms) => new Date(Date.now() + ms).toISOString();
const now = () => later(0);

// `onArrived(loadingId)`: a video of an already saved report finished uploading.
function createVideos({ db, dbPath, uploadsDir, telegram, onArrived = () => {} }) {
    const tmpDir = path.join(path.dirname(dbPath), 'video-tmp');
    const outDir = path.join(uploadsDir, 'videos');
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    db.exec(`
        CREATE TABLE IF NOT EXISTS loading_videos (
            id               TEXT PRIMARY KEY,
            loading_id       TEXT REFERENCES loadings(id) ON DELETE CASCADE,
            uploaded_by      TEXT NOT NULL,
            uploader_name    TEXT,
            status           TEXT NOT NULL,   -- uploading, queued, ready, failed, expired
            error            TEXT,
            source_size      INTEGER NOT NULL,
            size             INTEGER,
            duration         REAL,
            width            INTEGER,
            height           INTEGER,
            attempts         INTEGER NOT NULL DEFAULT 0,
            telegram_sent_at TEXT,
            telegram_tries   INTEGER NOT NULL DEFAULT 0,
            telegram_next_at TEXT,
            created_at       TEXT NOT NULL,
            expires_at       TEXT,
            removed_at       TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_videos_loading ON loading_videos(loading_id);
        CREATE INDEX IF NOT EXISTS idx_videos_status ON loading_videos(status);
    `);

    // Added after the first release of this table.
    const existing = new Set(db.prepare('PRAGMA table_info(loading_videos)').all().map((c) => c.name));
    for (const [name, type] of Object.entries({
        telegram_parts: 'INTEGER NOT NULL DEFAULT 0',   // files the original was sent as
        telegram_done: 'INTEGER NOT NULL DEFAULT 0',    // … and how many have arrived
        kept_at: 'TEXT',                                // a manager keeps it from being deleted
        kept_by: 'TEXT',
        arrived: 'TEXT',                                // JSON list of uploaded pieces
    })) {
        if (!existing.has(name)) db.exec(`ALTER TABLE loading_videos ADD COLUMN ${name} ${type}`);
    }

    const source = (id) => path.join(tmpDir, id);
    const video = (id) => path.join(outDir, `${id}.mp4`);
    const poster = (id) => path.join(outDir, `${id}.jpg`);
    const drop = (...files) => files.forEach((f) => fs.rmSync(f, { force: true }));
    const get = (id) => db.prepare('SELECT * FROM loading_videos WHERE id = ?').get(String(id));
    const set = (id, values) => {
        const cols = Object.keys(values);
        db.prepare(`UPDATE loading_videos SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
            .run(...cols.map((c) => values[c]), id);
    };

    const available = [FFMPEG, FFPROBE].every((bin) => spawnSync(bin, ['-version'], { windowsHide: true }).status === 0);
    if (!available) console.warn('⚠️  ffmpeg/ffprobe not found — video upload is switched off.');

    const children = new Set();
    let current = null;                  // id being converted
    let stopped = false;

    // ---- converting --------------------------------------------------------

    function run(bin, args, timeout) {
        return new Promise((resolve, reject) => {
            const proc = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            children.add(proc);
            // Reports must stay fast while a video is being converted.
            try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_LOW); } catch (e) { /* already ended */ }
            let out = '';
            let err = '';
            proc.stdout.on('data', (d) => { out += d; });
            proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
            const timer = setTimeout(() => proc.kill('SIGKILL'), timeout);
            proc.on('error', (e) => { clearTimeout(timer); children.delete(proc); reject(e); });
            proc.on('close', (code) => {
                clearTimeout(timer);
                children.delete(proc);
                if (code === 0) resolve(out);
                else reject(new Error(`${path.basename(bin)} ended with ${code}: ${err.trim().slice(-400)}`));
            });
        });
    }

    // The container is read from the bytes, never from the name, and ffmpeg is
    // told to use exactly that reader: a playlist dressed up as a video could
    // otherwise make it open other files on the server.
    function headOf(file) {
        const head = Buffer.alloc(12);
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
        return head;
    }
    const isQuickTime = (file) => headOf(file).toString('latin1', 8, 10) === 'qt';
    function formatOf(file) {
        const head = headOf(file);
        if (head.toString('latin1', 4, 8) === 'ftyp') return 'mov';
        if (head.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
        return null;
    }

    async function probe(file, format) {
        const out = await run(FFPROBE, [
            '-v', 'error', '-protocol_whitelist', 'file', '-f', format,
            '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file,
        ], 60000);
        const data = JSON.parse(out);
        const stream = (data.streams || []).find((s) => s.codec_type === 'video');
        return { stream, duration: Number(data.format && data.format.duration) || null };
    }

    class Rejected extends Error {}   // the file itself is the problem: do not retry

    async function convert(row) {
        const src = source(row.id);
        const partial = path.join(tmpDir, `${row.id}.out.mp4`);
        const format = formatOf(src);
        if (!format) throw new Rejected('not_video');

        let info;
        try { info = await probe(src, format); } catch (e) {
            if (stopped) throw e;
            throw new Rejected('not_video');
        }
        if (!info.stream) throw new Rejected('not_video');
        if (info.duration > MAX_SECONDS + 1) throw new Rejected('too_long');

        // As sharp as 2 Mbit/s allows, less for a long video so that the
        // server's disk does not fill up.
        const seconds = info.duration || MAX_SECONDS;
        const kbps = Math.max(MIN_KBPS, Math.min(2000, Math.floor((TARGET_BYTES * 8) / 1000 / seconds) - 96));
        await run(FFMPEG, [
            '-y', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '2', '-f', format, '-i', src,
            '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-t', String(MAX_SECONDS),
            // 720 is the SHORT side, whichever way the phone was held.
            '-vf', "scale=w='if(gte(iw,ih),-2,trunc(min(720,iw)/2)*2)':h='if(gte(iw,ih),trunc(min(720,ih)/2)*2,-2)',fps='min(source_fps,30)',format=yuv420p",
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-threads', '2',
            '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
            '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
            '-movflags', '+faststart', '-f', 'mp4', partial,
        ], CONVERT_TIMEOUT);

        const done = await probe(partial, 'mov');
        await run(FFMPEG, [
            '-y', '-v', 'error', '-i', partial, '-frames:v', '1', '-vf', 'scale=480:480:force_original_aspect_ratio=decrease',
            '-q:v', '5', poster(row.id),
        ], 60000);
        const size = fs.statSync(partial).size;
        // Two folders can be two volumes, where a rename is impossible.
        fs.copyFileSync(partial, video(row.id));
        if (!get(row.id)) return drop(src, partial, video(row.id), poster(row.id));   // cancelled meanwhile
        set(row.id, {
            status: 'ready', error: null, size, duration: done.duration,
            width: done.stream.width, height: done.stream.height, expires_at: later(KEEP_DAYS * DAY),
        });
        drop(partial);
        const { telegram_sent_at: sent } = get(row.id);
        if (sent || !telegram.enabled) drop(src);   // else it is still to be sent
        console.log(`🎬 Video ${row.id}: ${(row.source_size / MB).toFixed(1)} MB → ${(size / MB).toFixed(1)} MB (${done.stream.width}x${done.stream.height})`);
    }

    let converting = false;
    async function convertAll() {
        if (converting || !available) return;
        converting = true;
        try {
            for (;;) {
                const row = !stopped && db.prepare("SELECT * FROM loading_videos WHERE status = 'queued' ORDER BY created_at LIMIT 1").get();
                if (!row) break;
                try {
                    // Counted first, so a file that takes the whole server down
                    // cannot do it for ever.
                    if (row.attempts >= MAX_ATTEMPTS) throw new Rejected('failed');
                    set(row.id, { attempts: row.attempts + 1 });
                    current = row.id;
                    await convert(row);
                    current = null;
                } catch (e) {
                    if (stopped) break;
                    current = null;
                    console.error(`❌ Video ${row.id}: ${e.message}`);
                    drop(path.join(tmpDir, `${row.id}.out.mp4`));
                    // Refused for good: its original is of no further use.
                    if (e instanceof Rejected && e.message !== 'failed') drop(source(row.id));
                    if (e instanceof Rejected || row.attempts + 1 >= MAX_ATTEMPTS) {
                        set(row.id, {
                            status: 'failed', error: e instanceof Rejected ? e.message : 'failed',
                            expires_at: later(7 * DAY),
                        });
                    }
                }
            }
        } finally { converting = false; }
    }

    // ---- Telegram ----------------------------------------------------------
    // The group gets the ORIGINAL, byte for byte, as a file. The public Bot API
    // takes at most 50 MB. A larger one goes whole through our own Bot API
    // server; without that server it is cut into parts that play on their own. Cutting copies the pictures as they are: nothing is
    // compressed again and the resolution stays.

    const pattern = (id) => new RegExp(`^${id}\\.part\\d+\\.`);
    const dropParts = (id) => fs.readdirSync(tmpDir).filter((n) => pattern(id).test(n)).forEach((n) => drop(path.join(tmpDir, n)));

    async function filesToSend(row) {
        // When its original is gone (sent by an older release, or refused) the
        // converted copy is all there is.
        const original = [source(row.id), video(row.id)].find((f) => fs.existsSync(f));
        if (!original) return [];

        const format = formatOf(original);
        const ext = format === 'matroska' ? 'webm' : isQuickTime(original) ? 'mov' : 'mp4';
        const size = fs.statSync(original).size;
        if (size <= TELEGRAM_LIMIT) return [{ file: original, ext }];
        // Not when its parts have begun to arrive: the group would get both.
        if (size <= (telegram.maxWhole || 0) && row.telegram_tries < WHOLE_TRIES && !row.telegram_done) {
            return [{ file: original, ext, whole: true }];
        }

        const { duration } = await probe(original, format);
        if (!duration) throw new Error('the length of a large video is unknown');
        // A cut is only possible at a key frame, so parts vary in size; when
        // one is still too large, cut finer.
        for (let seconds = (duration * TELEGRAM_LIMIT * 0.85) / size; seconds > 0.5; seconds /= 1.6) {
            dropParts(row.id);
            await run(FFMPEG, [
                '-y', '-v', 'error', '-protocol_whitelist', 'file', '-f', format, '-i', original,
                '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
                '-f', 'segment', '-segment_time', seconds.toFixed(2), '-reset_timestamps', '1',
                '-segment_format', ext, path.join(tmpDir, `${row.id}.part%03d.${ext}`),
            ], CONVERT_TIMEOUT);
            const parts = fs.readdirSync(tmpDir).filter((n) => pattern(row.id).test(n)).sort().map((n) => path.join(tmpDir, n));
            if (parts.length && parts.every((p) => fs.statSync(p).size <= TELEGRAM_LIMIT)) return parts.map((file) => ({ file, ext }));
        }
        throw new Error('could not be cut into parts Telegram accepts');
    }

    async function sendOne(row) {
        const loading = db.prepare('SELECT * FROM loadings WHERE id = ?').get(row.loading_id);
        const files = await filesToSend(row);
        if (!files.length) return set(row.id, { telegram_next_at: '9999' });   // nothing left to send
        // An interrupted delivery goes on with the part that is missing —
        // unless the cut came out differently this time.
        let from = row.telegram_parts === files.length ? row.telegram_done : 0;
        set(row.id, { telegram_parts: files.length, telegram_done: from });
        for (; from < files.length; from++) {
            await telegram.sendVideoFile(loading, files[from], from + 1, files.length);
            if (stopped) return;
            set(row.id, { telegram_done: from + 1 });
        }
        set(row.id, { telegram_sent_at: now() });
        dropParts(row.id);
        if (get(row.id).status !== 'queued') drop(source(row.id));   // else the conversion still needs it
    }

    let sending = false;
    async function sendAll() {
        if (sending || !telegram.enabled) return;
        sending = true;
        try {
            for (;;) {
                const row = !stopped && db.prepare(`
                    SELECT * FROM loading_videos
                    WHERE status IN ('queued', 'ready', 'failed') AND (error IS NULL OR error = 'failed')
                      AND loading_id IS NOT NULL AND removed_at IS NULL
                      AND telegram_sent_at IS NULL AND (telegram_next_at IS NULL OR telegram_next_at <= ?)
                    ORDER BY created_at LIMIT 1`).get(now());
                if (!row) break;
                try {
                    await sendOne(row);
                } catch (e) {
                    if (stopped) break;
                    dropParts(row.id);
                    console.error(`❌ Telegram video ${row.id}: ${e.message}`);
                    // Telegram's own waiting time, else 1, 2, 4 … 60 minutes.
                    const wait = e.retryAfter || Math.min(60, 2 ** row.telegram_tries) * 60;
                    set(row.id, { telegram_tries: row.telegram_tries + 1, telegram_next_at: later(wait * 1000) });
                }
            }
        } finally { sending = false; }
    }

    /**
     * Sends a report's new videos once its text and photos are out, so that
     * they stand below them in the chat. Until then applyForm holds them back.
     */
    async function release(loadingId, before) {
        try { await before; } catch (e) { /* the photos' own problem */ }
        if (stopped) return;
        db.prepare('UPDATE loading_videos SET telegram_next_at = NULL WHERE loading_id = ? AND telegram_sent_at IS NULL AND telegram_tries = 0').run(loadingId);
        await sendAll();
    }

    // ---- deleting ----------------------------------------------------------

    function sweep() {
        const forget = (row) => {
            drop(source(row.id), video(row.id), poster(row.id));
            db.prepare('DELETE FROM loading_videos WHERE id = ?').run(row.id);
        };
        // Uploaded for a report that was never saved.
        db.prepare('SELECT id FROM loading_videos WHERE loading_id IS NULL AND created_at < ?').all(later(-DAY)).forEach(forget);

        // The phone never came back with the rest: the report must say so.
        for (const row of db.prepare("SELECT * FROM loading_videos WHERE status = 'uploading' AND loading_id IS NOT NULL").all()) {
            let moved = 0;
            try { moved = fs.statSync(source(row.id)).mtimeMs; } catch (e) { /* no file */ }
            if (Date.now() - Math.max(moved, Date.parse(row.created_at)) < LOST_AFTER) continue;
            drop(source(row.id));
            set(row.id, { status: 'failed', error: 'upload_lost' });
        }

        // Taken out of its report: the original has no one left to go to.
        db.prepare("SELECT id FROM loading_videos WHERE removed_at IS NOT NULL AND status <> 'queued'").all().forEach((row) => drop(source(row.id)));

        const due = db.prepare("SELECT * FROM loading_videos WHERE status IN ('ready', 'failed') AND kept_at IS NULL AND expires_at < ?").all(now());
        for (const row of due) {
            const owed = row.status === 'ready' && telegram.enabled && !row.telegram_sent_at && !row.removed_at;
            if (owed && row.expires_at > later(-KEEP_DAYS * DAY)) continue;
            drop(source(row.id), video(row.id));
            if (row.status === 'ready') set(row.id, { status: 'expired' });
            else set(row.id, { expires_at: null });
        }

        // Second names left by a crash while a large file was being sent.
        if (!sending) {
            const beside = path.dirname(tmpDir);
            for (const name of fs.readdirSync(beside)) {
                if (name.startsWith('video-send-')) fs.rmSync(path.join(beside, name), { recursive: true, force: true });
            }
        }

        // Pieces whose row is gone.
        for (const name of fs.readdirSync(tmpDir)) {
            if (!get(name.split('.')[0])) drop(path.join(tmpDir, name));
        }
    }

    function tick() {
        if (stopped) return;
        try { sweep(); } catch (e) { console.error('Video clean-up:', e.message); }
        convertAll().catch((e) => console.error('Video conversion:', e.message));
        sendAll().catch((e) => console.error('Video sending:', e.message));
    }

    // ---- what reports need ---------------------------------------------------

    const present = (row) => ({
        id: row.id,
        status: row.status,
        error: row.error,
        url: row.status === 'ready' ? `/uploads/videos/${row.id}.mp4` : null,
        poster: ['ready', 'expired'].includes(row.status) ? `/uploads/videos/${row.id}.jpg` : null,
        duration: row.duration,
        uploaded_by: row.uploader_name,
        sent: !!row.telegram_sent_at,
        expires_at: row.expires_at,
        kept_by: row.kept_at ? row.kept_by : null,
    });

    const listFor = (loadingId) => db
        .prepare('SELECT * FROM loading_videos WHERE loading_id = ? AND removed_at IS NULL ORDER BY created_at')
        .all(loadingId).map(present);

    /** Adds `videos` to every report of a list. */
    function addTo(loadings) {
        const byLoading = new Map();
        const rows = db.prepare('SELECT * FROM loading_videos WHERE loading_id IS NOT NULL AND removed_at IS NULL ORDER BY created_at').all();
        for (const row of rows) {
            if (!byLoading.has(row.loading_id)) byLoading.set(row.loading_id, []);
            byLoading.get(row.loading_id).push(present(row));
        }
        return loadings.map((l) => ({ ...l, videos: byLoading.get(l.id) || [] }));
    }

    const idsIn = (value) => [...new Set([].concat(value ?? []).filter((v) => typeof v === 'string' && v))];

    /**
     * Applies what a submitted form says about videos: `removed_videos` leave
     * the report, `video_ids` — uploads of this same user, finished or
     * still running — join it.
     * A video a manager keeps stays until the manager lets it go.
     * Returns how many videos have fully arrived.
     */
    const applyForm = db.transaction((loadingId, body, userId) => {
        for (const id of idsIn(body.removed_videos)) {
            db.prepare('UPDATE loading_videos SET removed_at = ? WHERE id = ? AND loading_id = ? AND removed_at IS NULL AND kept_at IS NULL').run(now(), id, loadingId);
        }
        let room = MAX_PER_REPORT - db
            .prepare("SELECT COUNT(*) AS c FROM loading_videos WHERE loading_id = ? AND removed_at IS NULL AND status IN ('uploading', 'queued', 'ready')")
            .get(loadingId).c;
        for (const id of idsIn(body.video_ids)) {
            if (room <= 0) break;
            room -= db.prepare(`UPDATE loading_videos SET loading_id = ?, telegram_next_at = ?
                WHERE id = ? AND loading_id IS NULL AND uploaded_by = ? AND status IN ('uploading', 'queued', 'ready', 'failed')`).run(loadingId, later(5 * 60000), id, userId).changes;
        }
        return usable(loadingId);
    });

    // Neither a file that turned out not to be a video nor one still on its way counts.
    const USABLE = "removed_at IS NULL AND status <> 'uploading' AND (error IS NULL OR error = 'failed')";
    const usable = (loadingId) => db.prepare(`SELECT COUNT(*) AS c FROM loading_videos WHERE loading_id = ? AND ${USABLE}`).get(loadingId).c;

    /** A manager keeps a video from being deleted, or lets it go again. */
    function keep(loadingId, id, on, username) {
        const row = get(id);
        if (!row || row.loading_id !== loadingId || row.removed_at || !['queued', 'ready'].includes(row.status)) return null;
        if (on) set(id, { kept_at: now(), kept_by: username });
        else {
            // Never gone the same minute: at least a week to change one's mind.
            const week = later(7 * DAY);
            set(id, { kept_at: null, kept_by: null, ...(row.expires_at && row.expires_at < week ? { expires_at: week } : {}) });
        }
        return listFor(loadingId);
    }

    // ---- uploading -----------------------------------------------------------

    const router = express.Router();
    // The upload named in the request, or an answered request and null.
    // "Not yours" differs from "not here": a phone shared by two people must
    // not throw away the first one's video because the second one signed in.
    const mine = (req, res) => {
        const row = get(req.params.id);
        if (row && !row.removed_at && row.uploaded_by === req.session.user.id) return row;
        res.status(row && !row.removed_at ? 403 : 404).json({ error: 'Video bulunamadı.' });
        return null;
    };

    router.post('/', (req, res) => {
        if (!available) return res.status(503).json({ error: 'Video yükleme şu anda kullanılamıyor.' });
        const size = Number(req.body.size);
        if (!Number.isInteger(size) || size < 1000) return res.status(400).json({ error: 'Geçersiz video.' });
        if (size > MAX_SIZE) return res.status(413).json({ error: 'Video en fazla 2 GB olabilir.' });

        const user = req.session.user;
        const waiting = db.prepare('SELECT COUNT(*) AS c FROM loading_videos WHERE uploaded_by = ? AND loading_id IS NULL').get(user.id).c;
        if (waiting >= MAX_WAITING_PER_USER) return res.status(429).json({ error: 'Kaydedilmemiş çok fazla video var. Önce raporu kaydedin.' });

        // Videos still on their way have a claim on the free space as well.
        const coming = db.prepare("SELECT * FROM loading_videos WHERE status = 'uploading' AND removed_at IS NULL").all()
            .reduce((sum, row) => sum + Math.min(row.source_size, missingOf(row).length * CHUNK), 0);
        // Cutting an original into parts for Telegram takes its size once more,
        // for one video at a time.
        const largest = Math.max(size, db.prepare(`SELECT MAX(source_size) AS m FROM loading_videos
            WHERE telegram_sent_at IS NULL AND removed_at IS NULL AND status IN ('uploading', 'queued', 'ready')`).get().m || 0);
        const parts = largest > TELEGRAM_LIMIT ? largest : 0;
        const disk = fs.statfsSync(tmpDir);
        if (disk.bavail * disk.bsize - coming - parts - size < MIN_FREE_DISK) {
            console.error('❌ Video refused: the disk is nearly full.');
            return res.status(507).json({ error: 'Sunucuda yeterli alan yok.' });
        }

        const id = crypto.randomUUID();   // also the public file name: unguessable
        fs.writeFileSync(source(id), '');
        db.prepare(`INSERT INTO loading_videos (id, uploaded_by, uploader_name, status, source_size, created_at, arrived)
                    VALUES (?, ?, ?, 'uploading', ?, ?, '[]')`).run(id, user.id, user.username, size, now());
        res.status(201).json({ id, chunk: CHUNK });
    });

    // Pieces that have arrived. They come in any order: a browser that uploads
    // in the background sends several at once.
    const pieces = (row) => Math.ceil(row.source_size / CHUNK);
    function arrivedOf(row) {
        if (row.arrived) return JSON.parse(row.arrived);
        // Begun under a release that only appended.
        let size = 0;
        try { size = fs.statSync(source(row.id)).size; } catch (e) { /* nothing yet */ }
        return Array.from({ length: Math.floor(size / CHUNK) }, (_, i) => i);
    }
    function missingOf(row) {
        if (row.status !== 'uploading') return [];
        const have = new Set(arrivedOf(row));
        return Array.from({ length: pieces(row) }, (_, i) => i).filter((i) => !have.has(i));
    }

    router.get('/:id', (req, res) => {
        const row = mine(req, res);
        if (!row) return;
        res.json({ size: row.source_size, chunk: CHUNK, missing: missingOf(row), error: row.error, attached: !!row.loading_id });
    });

    router.put('/:id', express.raw({ type: 'application/octet-stream', limit: CHUNK }), async (req, res, next) => {
        const row = mine(req, res);
        if (!row) return;
        if (row.status !== 'uploading') return res.json({ received: row.source_size, done: true });

        const offset = Number(req.query.offset);
        const piece = req.body;
        const wrong = offset % CHUNK !== 0 || offset < 0 || offset >= row.source_size
            || !Buffer.isBuffer(piece) || piece.length !== Math.min(CHUNK, row.source_size - offset);
        if (wrong) return res.status(409).json({ received: (missingOf(row)[0] ?? pieces(row)) * CHUNK });

        try {
            const had = arrivedOf(row);
            const file = await fs.promises.open(source(row.id), 'r+');
            try { await file.write(piece, 0, piece.length, offset); } finally { await file.close(); }

            // Other pieces, or the report itself, may have come in meanwhile.
            const fresh = get(row.id);
            if (!fresh || fresh.status !== 'uploading') return res.json({ received: row.source_size, done: true });
            const arrived = [...new Set([...(fresh.arrived ? JSON.parse(fresh.arrived) : had), offset / CHUNK])];
            set(row.id, { arrived: JSON.stringify(arrived) });
            const missing = missingOf(get(row.id));
            if (missing.length) return res.json({ received: missing[0] * CHUNK, done: false });

            if (!formatOf(source(row.id))) {
                drop(source(row.id));
                if (fresh.loading_id) set(row.id, { status: 'failed', error: 'not_video' });
                else db.prepare('DELETE FROM loading_videos WHERE id = ?').run(row.id);
                return res.status(400).json({ error: 'Bu dosya desteklenen bir video değil.' });
            }
            set(row.id, { status: 'queued' });
            res.json({ received: row.source_size, done: true });
            convertAll().catch((e) => console.error('Video conversion:', e.message));
            // Its report was saved before the upload ended.
            if (fresh.loading_id && !fresh.removed_at) {
                Promise.resolve(onArrived(fresh.loading_id)).then(sendAll)
                    .catch((e) => console.error('Video arrival:', e.message));
            }
        } catch (e) {
            next(e);
        }
    });

    // Taken out of the form before the report was saved. The files go with the
    // next clean-up when the video is being converted right now.
    router.delete('/:id', (req, res) => {
        const row = mine(req, res);
        if (!row) return;
        if (!row.loading_id) {       // in a saved report only an edit removes it
            set(row.id, { created_at: later(-2 * DAY) });
            if (row.status !== 'queued') sweep();
        }
        res.json({ ok: true });
    });

    let timer = null;
    return {
        router,
        listFor,
        addTo,
        applyForm,
        keep,
        release: (id, before) => { release(id, before).catch((e) => console.error('Video sending:', e.message)); },
        start() {
            // Reports left as drafts when only a photo counted.
            db.prepare(`UPDATE loadings SET is_draft = 0 WHERE is_draft = 1 AND id IN (SELECT loading_id FROM loading_videos WHERE ${USABLE})`).run();
            if (telegram.start) telegram.start();
            tick();
            timer = setInterval(tick, 60000);
        },
        stop() {
            stopped = true;
            clearInterval(timer);
            if (telegram.stop) telegram.stop();
            // Being interrupted by a restart is not a failed attempt.
            if (current) db.prepare('UPDATE loading_videos SET attempts = attempts - 1 WHERE id = ?').run(current);
            children.forEach((proc) => proc.kill('SIGKILL'));
        },
    };
}

module.exports = { createVideos };
