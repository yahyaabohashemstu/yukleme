'use strict';

// =============================================================================
// Telegram's own Bot API server, run beside the app inside the same container.
//
// The public api.telegram.org takes at most 50 MB from a bot. This program
// talks to Telegram directly and takes 2000 MB, so a large video arrives as ONE
// file. Only those files go through it; messages and photos keep using
// api.telegram.org, and when this server is missing or fails, lib/videos.js
// falls back to cutting the video into parts.
//
// Needs TELEGRAM_API_ID and TELEGRAM_API_HASH (free, from my.telegram.org).
// Without them nothing is started.
// =============================================================================

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const MAX_FILE = 2000 * 1024 * 1024;
const SEND_TIMEOUT = 3 * 60 * 60 * 1000;

// `command`: the program and its first arguments.
function createBotApiServer({ token, apiId, apiHash, dir, port = 8081, command }) {
    const enabled = !!(token && apiId && apiHash && fs.existsSync(command[0]));
    let child = null;
    let stopped = false;
    let timer = null;
    let pause = 5000;

    function start() {
        if (!enabled) {
            if (apiId || apiHash) console.warn('⚠️ Bot API server not started: it needs TELEGRAM_BOT_TOKEN, TELEGRAM_API_ID, TELEGRAM_API_HASH and the program itself.');
            return;
        }
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const begun = Date.now();
        // The keys go by environment: arguments are visible in the process list.
        child = spawn(command[0], [...command.slice(1), '--local', '--http-ip-address=127.0.0.1', `--http-port=${port}`,
            `--dir=${dir}`, `--temp-dir=${os.tmpdir()}`], {
            stdio: 'ignore', windowsHide: true,
            env: { PATH: process.env.PATH, TELEGRAM_API_ID: apiId, TELEGRAM_API_HASH: apiHash },
        });
        console.log('✅ Bot API server started (files up to 2000 MB).');
        let over = false;
        const ended = (why) => {
            if (over) return;
            over = true;
            child = null;
            if (stopped) return;
            // Also the normal case during a redeploy: the previous container
            // still holds the folder for a few seconds.
            if (Date.now() - begun > 60000) pause = 5000;
            console.error(`❌ Bot API server ended (${why}); again in ${pause / 1000}s.`);
            timer = setTimeout(start, pause);
            pause = Math.min(pause * 2, 5 * 60000);
        };
        child.on('error', (e) => ended(e.code || e.message));
        child.on('exit', (code, signal) => ended(signal || `code ${code}`));
    }

    function stop() {
        stopped = true;
        clearTimeout(timer);
        if (child) child.kill('SIGTERM');
    }

    /** Calls a method. A refusal is thrown with `retryAfter` when Telegram gave a waiting time. */
    function call(method, params) {
        return new Promise((resolve, reject) => {
            const body = JSON.stringify(params);
            const req = http.request({
                host: '127.0.0.1', port, method: 'POST', path: `/bot${token}/${method}`,
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            }, (res) => {
                let text = '';
                res.on('data', (d) => { text += d; });
                res.on('error', reject);
                res.on('end', () => {
                    let answer;
                    try { answer = JSON.parse(text); } catch (e) { return reject(new Error(`Bot API server: HTTP ${res.statusCode}`)); }
                    if (answer.ok) return resolve(answer.result);
                    const error = new Error(`Bot API server: ${answer.description}`);
                    const wait = answer.parameters && answer.parameters.retry_after;
                    if (wait) error.retryAfter = Number(wait) + 1;
                    reject(error);
                });
            });
            // It answers only once Telegram has the whole file.
            req.setTimeout(SEND_TIMEOUT, () => req.destroy(new Error('Bot API server: no answer')));
            req.on('error', (e) => reject(new Error(`Bot API server: ${e.code || e.message}`)));
            req.end(body);
        });
    }

    /** Sends a file from this disk under the name `filename`. Nothing is copied. */
    async function sendFile(chat, file, filename, caption) {
        // Telegram shows the name on disk, so it gets a second name for a while.
        const folder = fs.mkdtempSync(path.join(path.dirname(file), '..', 'video-send-'));
        const named = path.join(folder, filename);
        try {
            fs.linkSync(file, named);
            return await call('sendDocument', {
                chat_id: chat, document: `file://${named}`, caption, disable_content_type_detection: true,
            });
        } finally { fs.rmSync(folder, { recursive: true, force: true }); }
    }

    return { enabled, maxFile: enabled ? MAX_FILE : 0, start, stop, call, sendFile };
}

module.exports = { createBotApiServer };
