// ============================================================================
// video-upload.js — carries a report video to the server, whatever happens to
// the page. Loaded by the pages and by the service worker (sw.js).
//
// The file is first copied into the browser's own storage (IndexedDB), then
// sent in pieces. The server knows which pieces it has, in any order, so any
// of these can carry on where another stopped:
//
//   1. the browser itself (Background Fetch: Chrome and Edge, also Android):
//      goes on after the app is closed and shows its own notification;
//   2. the open page, where the browser cannot do that — iPhones above all.
//      Closing the app pauses it; the next open continues;
//   3. the service worker (Background Sync), when 1 gave up.
// ============================================================================
(function (self) {
    'use strict';

    var inWorker = typeof self.document === 'undefined';

    // ---- stored uploads: { id, file, size, chunk, name, form, created } ------

    function store(mode, work) {
        return new Promise(function (resolve, reject) {
            var open = self.indexedDB.open('yukleme-videos', 1);
            open.onupgradeneeded = function () { open.result.createObjectStore('uploads', { keyPath: 'id' }); };
            open.onerror = function () { reject(open.error); };
            open.onsuccess = function () {
                var tx = open.result.transaction('uploads', mode);
                var request = work(tx.objectStore('uploads'));
                tx.oncomplete = function () { open.result.close(); resolve(request.result); };
                tx.onerror = tx.onabort = function () { open.result.close(); reject(tx.error); };
            };
        });
    }
    var save = function (rec) { return store('readwrite', function (s) { return s.put(rec); }); };
    var load = function (id) { return store('readonly', function (s) { return s.get(id); }); };
    var all = function () { return store('readonly', function (s) { return s.getAll(); }); };
    var drop = function (id) { return store('readwrite', function (s) { return s.delete(id); }); };

    // ---- talking to the server -------------------------------------------------

    // Errors carry a `kind`: refused (will be refused again), gone (the server
    // does not have this upload), locked (signed out, or somebody else's).
    // Without one it is the connection, which may pass.
    function failure(kind, message) { var e = new Error(message || kind); e.kind = kind; return e; }

    async function call(method, url, options) {
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, 90000);
        try {
            var res = await fetch(url, Object.assign({ method: method, signal: controller.signal, cache: 'no-store' }, options));
            var body = await res.json().catch(function () { return {}; });
            if (res.ok) return body;
            if (res.status === 401 || res.status === 403) throw failure('locked');
            if (res.status === 404) throw failure('gone');
            if (res.status === 400) throw failure('refused', 'not_video');
            // The app's own "disk full" is an answer; other 5xx may pass.
            if (res.status === 413 || res.status === 429 || res.status === 507) throw failure('refused', body.error);
            throw new Error('HTTP ' + res.status);
        } finally { clearTimeout(timer); }
    }

    /** What the server has: { size, chunk, missing: [piece…], attached }. */
    async function state(id) {
        var s = await call('GET', '/api/videos/' + id);
        if (s.error && s.error !== 'failed') throw failure('refused', s.error);
        return s;
    }

    function piece(rec, index) { return rec.file.slice(index * rec.chunk, (index + 1) * rec.chunk); }
    function pieceUrl(rec, index) { return '/api/videos/' + rec.id + '?offset=' + index * rec.chunk; }
    var HEADERS = { 'Content-Type': 'application/octet-stream' };
    var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

    // One video at a time, over all tabs and the service worker: ten at once
    // would share a weak connection until every piece runs into its time limit.
    var queue = Promise.resolve();
    function alone(work) {
        var locks = self.navigator.locks;
        if (locks) return locks.request('video-send', work);
        var turn = queue.then(work);
        queue = turn.catch(function () {});
        return turn;
    }

    var moved = 0;                             // when a piece of any video last arrived

    /** Sends every missing piece itself. Keeps trying while the connection is away. */
    function push(rec, watch) {
        return alone(async function () {
            var wait = 1000;
            for (;;) {
                if (watch.cancelled) return;
                try {
                    var s = await state(rec.id);
                    var missing = s.missing.slice();
                    while (missing.length) {
                        if (watch.cancelled) return;
                        if (watch.progress) watch.progress(1 - missing.length / Math.ceil(rec.size / rec.chunk));
                        await call('PUT', pieceUrl(rec, missing[0]), { headers: HEADERS, body: piece(rec, missing[0]) });
                        missing.shift();
                        moved = Date.now();
                        wait = 1000;
                    }
                    if (s.missing.length === 0) return;
                    // once more round: ask the server whether it has everything
                } catch (error) {
                    if (error.kind) throw error;
                    if (watch.waiting) watch.waiting();
                    await sleep(wait);
                    wait = Math.min(wait * 2, 15000);
                }
            }
        });
    }

    // ---- handing over to the browser --------------------------------------------

    async function registration() {
        if (inWorker) return self.registration;
        var sw = self.navigator.serviceWorker;
        // On a first visit it is still being installed.
        return sw ? Promise.race([sw.ready, sleep(5000).then(function () { return null; })]) : null;
    }

    // Chrome may take a video and never answer the page, above all when several
    // are handed over in the same moment. Still all are handed over at once: the
    // app may be closed the next second. So no answer is waited for without end;
    // the server knows what really arrives.
    function soon(promise, ms, otherwise) {
        return Promise.race([promise, sleep(ms).then(function () { return otherwise; })]);
    }

    async function handOver(rec, title) {
        try {
            var reg = await registration();
            if (!reg || !reg.active) return null;
            if (reg.sync) reg.sync.register('videos').catch(function () { /* not allowed: no net below 1 */ });
            if (!reg.backgroundFetch) return null;
            var running = await soon(reg.backgroundFetch.get('video-' + rec.id), 3000, null);
            if (running) return running;
            var missing = (await state(rec.id)).missing;
            if (!missing.length) return null;
            return await soon(reg.backgroundFetch.fetch('video-' + rec.id, missing.map(function (i) {
                return new Request(pieceUrl(rec, i), { method: 'PUT', headers: HEADERS, body: piece(rec, i) });
            }), {
                title: title,
                icons: [{ src: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
                uploadTotal: missing.reduce(function (sum, i) { return sum + piece(rec, i).size; }, 0)
            }), 5000, true);
        } catch (error) {
            if (error.kind) throw error;
            return null;                       // not allowed on this device: the page sends
        }
    }

    /**
     * Uploads a stored video from an open page. `watch`: { title, progress(0..1),
     * waiting(), background(yes), cancelled }. Resolves when the server has it all.
     */
    async function run(rec, watch) {
        var job = rec.stored === false ? null : await handOver(rec, watch.title);
        watch.background(!!job);
        var last = -1;
        moved = Date.now();
        while (job && !watch.cancelled) {
            await sleep(1500);
            try {
                var s = await state(rec.id);
                if (!s.missing.length) return;
                if (s.missing.length !== last) { last = s.missing.length; moved = Date.now(); }
                watch.progress(1 - s.missing.length / Math.ceil(rec.size / rec.chunk));
            } catch (error) {
                if (error.kind) throw error;
                moved = Date.now();            // offline: the browser waits as well
                watch.waiting();
                continue;
            }
            var reg = await registration();
            job = reg && await soon(reg.backgroundFetch.get('video-' + rec.id), 3000, job);
            // Stuck: send from here. While another video moves, this one is only
            // waiting for its turn in the browser's own queue.
            if (Date.now() - moved > 90000) break;
        }
        if (watch.cancelled) return;
        if (!job) watch.background(false);
        await push(rec, watch);
    }

    async function cancel(id) {
        try {
            var reg = await registration();
            var job = reg && reg.backgroundFetch && await soon(reg.backgroundFetch.get('video-' + id), 3000, null);
            if (job) await soon(job.abort(), 3000);
        } catch (e) { /* nothing was running */ }
        await drop(id).catch(function () {});
        await call('DELETE', '/api/videos/' + id).catch(function () { /* the server cleans up by itself */ });
    }

    /** Frees the phone's copy once the server has the video. True when it does. */
    async function settle(id) {
        try {
            var s = await state(id);
            if (s.missing.length) return false;
            if (s.attached) await drop(id);
            else {
                // Its report is not saved yet: remembered, so the form can show it again.
                var rec = await load(id);
                if (rec && rec.file) { rec.file = null; await save(rec); }
            }
            return true;
        } catch (error) {
            if (error.kind === 'gone' || error.kind === 'refused') { await drop(id); return true; }
            return false;
        }
    }

    /** Service worker: finish whatever is left. Rejects so the browser tries again. */
    async function finishAll() {
        var left = 0;
        for (var rec of await all()) {
            if (!rec.file || await settle(rec.id)) continue;
            // The browser is already on it.
            if (self.registration.backgroundFetch && await self.registration.backgroundFetch.get('video-' + rec.id)) continue;
            try { await push(rec, {}); await settle(rec.id); } catch (e) { if (e.kind !== 'locked') left++; }
        }
        if (left) throw new Error(left + ' video(s) left');
    }

    self.VideoUpload = {
        call: call, state: state, save: save, all: all, drop: drop,
        run: run, cancel: cancel, settle: settle, finishAll: finishAll
    };
})(self);
