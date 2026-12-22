// ============================================================================
// videos.js — report videos in the browser, for the loader and the manager.
//
//   VideoField.html(existing)   the "add a video" block of a report form
//   VideoField.ready(form)      wait for running uploads before submitting;
//                               false = do not submit
//   VideoField.reset(form)      empty the block after a report was sent
//   VideoField.section(report)  the videos of a saved report
//
// A video starts uploading the moment it is chosen, in small pieces, while the
// rest of the form is still being filled. A lost connection continues from the
// last piece that arrived. The finished upload puts a hidden `video_ids` field
// in the form; everything after that happens on the server (lib/videos.js).
// ============================================================================
(function () {
    'use strict';

    var MAX_SIZE = 500 * 1024 * 1024;
    var MAX_SECONDS = 5 * 60;
    var MAX_COUNT = 3;
    var PATIENCE = 3 * 60 * 1000;      // how long to keep retrying one piece

    var uploads = new Map();           // item element -> upload state

    function t(key, fallback, values) {
        var text = window.i18n && window.i18n.t ? window.i18n.t(key, fallback) : fallback;
        Object.keys(values || {}).forEach(function (k) { text = text.replace('{' + k + '}', values[k]); });
        return text;
    }
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function clock(seconds) {
        var s = Math.round(seconds || 0);
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    // ---- the form block ----------------------------------------------------

    function html(existing) {
        var kept = (existing || []).filter(function (v) { return v.status !== 'expired'; }).map(function (v) {
            return '<div class="video-item" data-id="' + esc(v.id) + '"' + (v.status === 'failed' ? ' data-failed' : '') + '>' +
                (v.poster ? '<img src="' + esc(v.poster) + '" alt="">' : '<span class="video-item-icon">🎬</span>') +
                '<div class="video-item-text"><b>' + (v.duration ? clock(v.duration) : t('video.one', 'Video')) + '</b><small>' + esc(stateText(v)) + '</small></div>' +
                // kept by a manager: only a manager can let it go
                (v.kept_by ? '' : '<button type="button" class="remove-row-btn" onclick="VideoField.removeSaved(this)">✕</button>') + '</div>';
        }).join('');
        return '<div class="video-field">' +
            '<p class="video-hint" data-i18n="video.hint">' + t('video.hint', 'En fazla 3 video, her biri en çok 5 dakika.') + '</p>' +
            '<div class="video-items">' + kept + '</div>' +
            '<input type="file" accept="video/*" hidden onchange="VideoField.pick(this)">' +
            '<button type="button" class="add-row-btn" onclick="this.previousElementSibling.click()"><span>➕</span> ' +
            '<span data-i18n="video.add">' + t('video.add', 'Video Ekle') + '</span></button></div>';
    }

    function removeSaved(btn) {
        var item = btn.closest('.video-item');
        var gone = document.createElement('input');
        gone.type = 'hidden';
        gone.name = 'removed_videos';
        gone.value = item.dataset.id;
        item.closest('.video-field').appendChild(gone);
        item.remove();
    }

    function pick(input) {
        var file = input.files[0];
        input.value = '';              // so the same file can be chosen again
        if (!file) return;
        var field = input.closest('.video-field');
        if (field.querySelectorAll('.video-item:not([data-failed])').length >= MAX_COUNT) {
            return window.showToast(t('video.too_many', 'Bir rapora en fazla 3 video eklenebilir.'), 'warning');
        }
        if (file.size > MAX_SIZE) return window.showToast(t('video.too_big', 'Video 500 MB sınırını aşıyor.'), 'error');

        var item = document.createElement('div');
        item.className = 'video-item';
        item.innerHTML = '<span class="video-item-icon">🎬</span>' +
            '<div class="video-item-text"><b></b><small></small><progress max="1" value="0"></progress></div>' +
            '<button type="button" class="video-retry" hidden>🔄</button>' +
            '<button type="button" class="remove-row-btn">✕</button>';
        item.querySelector('b').textContent = file.name;
        item.querySelector('.remove-row-btn').onclick = function () { discard(item); };
        item.querySelector('.video-retry').onclick = function () { start(item); };
        item.querySelector('.video-retry').setAttribute('aria-label', t('video.retry', 'Tekrar dene'));
        field.querySelector('.video-items').appendChild(item);

        uploads.set(item, { file: file, id: null, chunk: 0, sent: 0, state: 'running', cancelled: false, promise: null });
        start(item);
    }

    function say(item, text, sent) {
        item.querySelector('small').textContent = text;
        if (sent != null) item.querySelector('progress').value = sent;
    }

    function start(item) {
        var up = uploads.get(item);
        up.state = 'running';
        item.removeAttribute('data-failed');
        item.querySelector('.video-retry').hidden = true;
        item.querySelector('progress').hidden = false;
        up.promise = send(item, up).then(function () {
            if (up.cancelled) return;
            up.state = 'done';
            item.querySelector('progress').hidden = true;
            say(item, t('video.uploaded', 'Yüklendi ✓'));
            var hidden = document.createElement('input');
            hidden.type = 'hidden';
            hidden.name = 'video_ids';
            hidden.value = up.id;
            item.appendChild(hidden);
        }, function (error) {
            if (up.cancelled) return;
            up.state = 'failed';
            item.setAttribute('data-failed', '');
            item.querySelector('progress').hidden = true;
            // A refused file is refused again; anything else is worth retrying.
            item.querySelector('.video-retry').hidden = !!error.refused;
            say(item, error.refused ? error.message : t('video.upload_failed', 'Yüklenemedi. Bağlantıyı kontrol edip tekrar deneyin.'));
        });
    }

    // The length, when the browser can read it; the server checks again.
    function secondsOf(file) {
        return new Promise(function (resolve) {
            var v = document.createElement('video');
            var url = URL.createObjectURL(file);
            var end = function (value) { clearTimeout(timer); URL.revokeObjectURL(url); resolve(value); };
            var timer = setTimeout(function () { end(null); }, 4000);
            v.preload = 'metadata';
            v.onloadedmetadata = function () { end(isFinite(v.duration) ? v.duration : null); };
            v.onerror = function () { end(null); };
            v.src = url;
        });
    }

    function refuse(message) { var e = new Error(message); e.refused = true; return e; }

    async function call(method, url, options) {
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, 90000);
        try {
            var res = await fetch(url, Object.assign({ method: method, signal: controller.signal }, options));
            var body = await res.json().catch(function () { return {}; });
            // 4xx is an answer about the request; the rest may pass by itself.
            // The app's own 503/507 carry an error text and are answers too —
            // except the service worker's "offline" reply.
            if (res.status !== 409 && (res.status < 500 || res.status === 507) && !res.ok) {
                if (res.status === 400) throw refuse(t('video.invalid', 'Bu dosya desteklenen bir video değil.'));
                throw refuse(body.error || 'HTTP ' + res.status);
            }
            if (!res.ok && res.status !== 409) throw new Error('HTTP ' + res.status);
            return body;
        } finally { clearTimeout(timer); }
    }

    async function send(item, up) {
        if (!up.id) {
            say(item, t('video.preparing', 'Hazırlanıyor…'), 0);
            var seconds = await secondsOf(up.file);
            if (seconds > MAX_SECONDS + 1) throw refuse(t('video.too_long', 'Video 5 dakikadan uzun.'));
            if (up.cancelled) return;
            var made = await call('POST', '/api/videos', {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ size: up.file.size })
            });
            up.id = made.id;
            up.chunk = made.chunk;
        }
        var lastProgress = Date.now();
        var wait = 1000;
        for (;;) {
            if (up.cancelled) { forget(up); return; }
            var percent = Math.floor(up.sent / up.file.size * 100);
            say(item, t('video.uploading', 'Yükleniyor… %{n}', { n: percent }), up.sent / up.file.size);
            try {
                var answer = await call('PUT', '/api/videos/' + up.id + '?offset=' + up.sent, {
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: up.file.slice(up.sent, up.sent + up.chunk)
                });
                if (answer.done) return;
                if (answer.received == null || answer.received === up.sent) throw new Error('busy');
                up.sent = answer.received;
                lastProgress = Date.now();
                wait = 1000;
            } catch (error) {
                if (error.refused || Date.now() - lastProgress > PATIENCE) throw error;
                say(item, t('video.waiting', 'Bağlantı bekleniyor… %{n}', { n: percent }));
                await sleep(wait);
                wait = Math.min(wait * 2, 15000);
            }
        }
    }

    function forget(up) {
        if (up.id) fetch('/api/videos/' + up.id, { method: 'DELETE' }).catch(function () { /* the server cleans up by itself */ });
    }

    function discard(item) {
        var up = uploads.get(item);
        up.cancelled = true;
        if (up.state !== 'running') forget(up);   // a running one ends at its next piece
        uploads.delete(item);
        item.remove();
    }

    function itemsOf(form) {
        return [].slice.call(form.querySelectorAll('.video-item')).filter(function (i) { return uploads.has(i); });
    }

    async function ready(form) {
        var running = function () { return itemsOf(form).filter(function (i) { return uploads.get(i).state === 'running'; }); };
        if (running().length) {
            var btn = form.querySelector('button[type="submit"]');
            var label = btn.innerHTML;
            var was = btn.disabled;
            btn.disabled = true;
            btn.textContent = t('video.wait_submit', 'Video yükleniyor, bitince gönderilecek…');
            while (running().length && form.isConnected) {
                await Promise.race([uploads.get(running()[0]).promise, sleep(500)]);
            }
            btn.innerHTML = label;
            btn.disabled = was;
        }
        if (!form.isConnected) return false;       // the dialog was closed meanwhile
        if (itemsOf(form).some(function (i) { return uploads.get(i).state === 'failed'; })) {
            window.showToast(t('video.fix_first', 'Bir video yüklenemedi. Tekrar deneyin veya listeden kaldırın.'), 'error');
            return false;
        }
        return true;
    }

    function reset(form) {
        itemsOf(form).forEach(function (i) { uploads.delete(i); i.remove(); });
    }

    // Form blocks replaced by a re-render leave their uploads behind.
    function pending() {
        uploads.forEach(function (up, item) {
            if (!item.isConnected) { up.cancelled = true; if (up.state !== 'running') forget(up); uploads.delete(item); }
        });
        return uploads.size > 0;
    }

    window.addEventListener('beforeunload', function (event) {
        if (pending()) { event.preventDefault(); event.returnValue = ''; }
    });

    // ---- a saved report ------------------------------------------------------

    function stateText(v) {
        if (v.status === 'queued') return t('video.processing', 'Video hazırlanıyor…');
        if (v.status === 'expired') {
            return v.sent ? t('video.expired', 'Süresi doldu, sunucudan silindi. Telegram grubunda bulabilirsiniz.')
                : t('video.expired_unsent', 'Süresi doldu, sunucudan silindi.');
        }
        if (v.status === 'failed') {
            return v.error === 'too_long' ? t('video.too_long', 'Video 5 dakikadan uzun.')
                : t('video.failed', 'Video işlenemedi. Lütfen yeniden ekleyin.');
        }
        if (v.kept_by) return t('video.kept', '{u} tarafından saklandı, silinmez', { u: v.kept_by });
        var date = v.expires_at ? new Date(v.expires_at).toLocaleDateString('tr-TR') : '';
        return (v.sent ? t('video.sent', 'Telegram’a gönderildi') + ' • ' : '') +
            t('video.until', '{d} tarihinde silinir', { d: date });
    }

    function cards(videos, manager) {
        return videos.map(function (v) {
            var picture = v.status === 'ready'
                ? '<video controls playsinline preload="none" poster="' + esc(v.poster) + '" src="' + esc(v.url) + '"></video>'
                : '<div class="video-blank"' + (v.poster ? ' style="background-image:url(\'' + esc(v.poster) + '\')"' : '') + '><span>' + (v.status === 'queued' ? '⏳' : '🎬') + '</span></div>';
            return '<figure class="video-card">' + picture + '<figcaption>' +
                (v.uploaded_by ? '<b>' + esc(v.uploaded_by) + '</b> ' : '') + esc(stateText(v)) + '</figcaption>' +
                (manager && v.status === 'ready'
                    ? '<button type="button" class="video-keep" aria-pressed="' + !!v.kept_by + '" onclick="VideoField.keep(this, \'' + esc(v.id) + '\')">' +
                        (v.kept_by ? '🔒 ' + t('video.unkeep', 'Saklamayı Kaldır') : '💾 ' + t('video.keep', 'Videoyu Sakla')) + '</button>'
                    : '') + '</figure>';
        }).join('');
    }

    var shown = {};                    // report id -> the report on screen

    // `manager` adds the button that keeps a video from being deleted.
    function section(report, manager) {
        var videos = report.videos || [];
        if (!videos.length) return '';
        shown[report.id] = report;
        if (videos.some(function (v) { return v.status === 'queued'; })) setTimeout(function () { follow(report); }, 4000);
        return '<div class="detail-section video-section"><h3>🎬 <span data-i18n="video.title">' + t('video.title', 'Videolar') + '</span></h3>' +
            '<div class="video-cards" data-report="' + esc(report.id) + '"' + (manager ? ' data-manager' : '') + '>' + cards(videos, manager) + '</div></div>';
    }

    // Shows a video as soon as it is converted, without reopening the report.
    async function follow(report) {
        var box = document.querySelector('.video-cards[data-report="' + report.id + '"]');
        if (!box || !box.offsetParent) return;
        try {
            var res = await fetch('/api/loadings/' + report.id + '/videos');
            if (res.ok) {
                var fresh = await res.json();
                if (JSON.stringify(fresh) !== JSON.stringify(report.videos)) {
                    report.videos = fresh;
                    // never under a video somebody is watching
                    if (![].some.call(box.querySelectorAll('video'), function (v) { return !v.paused; })) box.innerHTML = cards(fresh, 'manager' in box.dataset);
                }
            }
        } catch (e) { /* offline: try again below */ }
        if (report.videos.some(function (v) { return v.status === 'queued'; })) setTimeout(function () { follow(report); }, 4000);
    }

    async function keep(btn, id) {
        var box = btn.closest('.video-cards');
        var report = shown[box.dataset.report];
        btn.disabled = true;
        try {
            var res = await fetch('/api/loadings/' + report.id + '/videos/' + id + '/keep', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ keep: btn.getAttribute('aria-pressed') !== 'true' })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            report.videos = await res.json();
            box.innerHTML = cards(report.videos, true);
        } catch (e) {
            btn.disabled = false;
            window.showToast(t('video.keep_failed', 'İşlem yapılamadı. Tekrar deneyin.'), 'error');
        }
    }

    window.VideoField = { keep: keep, html: html, pick: pick, removeSaved: removeSaved, ready: ready, reset: reset, pending: pending, section: section };

    // The create form's block is part of the page itself.
    function mount() {
        [].forEach.call(document.querySelectorAll('[data-video-field]'), function (el) { el.outerHTML = html([]); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();
