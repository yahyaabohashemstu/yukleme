// ============================================================================
// videos.js — report videos in the browser, for the loader and the manager.
//
//   VideoField.html(existing)   the "add a video" block of a report form
//   VideoField.ready(form)      before submitting; false = do not submit
//   VideoField.saved(form, report)  after the report was saved
//   VideoField.section(report)  the videos of a saved report
//
// A video starts uploading the moment it is chosen, while the rest of the form
// is still being filled, and the report can be saved without waiting for it:
// the server adds the video when it arrives. How it gets there, also after the
// app was closed, is video-upload.js; what happens then is lib/videos.js.
// ============================================================================
(function () {
    'use strict';

    var MAX_SIZE = 2000 * 1024 * 1024;
    var MAX_SECONDS = 15 * 60;
    var MAX_COUNT = 10;

    var uploads = new Map();           // item element -> upload, while it is in a form
    var preparing = Promise.resolve(); // the last preparation in line
    var travelling = new Map();        // id -> upload of a saved report, still on its way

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
            return '<div class="video-item" data-id="' + esc(v.id) + '"' + (v.status === 'failed' ? ' data-failed' : v.status === 'uploading' ? ' data-uploading' : '') + '>' +
                (v.poster ? '<img src="' + esc(v.poster) + '" alt="">' : '<span class="video-item-icon">🎬</span>') +
                '<div class="video-item-text"><b>' + (v.duration ? clock(v.duration) : t('video.one', 'Video')) + '</b><small>' + esc(stateText(v)) + '</small></div>' +
                // kept by a manager: only a manager can let it go
                (v.kept_by ? '' : '<button type="button" class="remove-row-btn" onclick="VideoField.removeSaved(this)">✕</button>') + '</div>';
        }).join('');
        // Coloured once it is on the page.
        if (kept) setTimeout(function () { [].forEach.call(document.querySelectorAll('.video-field'), paint); }, 0);
        return '<div class="video-field">' +
            '<p class="video-hint" data-i18n="video.hint">' + t('video.hint', 'En fazla 10 video, her biri en çok 15 dakika.') + '</p>' +
            '<div class="video-items">' + kept + '</div>' +
            '<p class="video-note" hidden></p>' +
            '<input type="file" accept="video/*" multiple hidden onchange="VideoField.pick(this)">' +
            '<button type="button" class="add-row-btn" onclick="this.previousElementSibling.click()"><span>➕</span> ' +
            '<span data-i18n="video.add">' + t('video.add', 'Video Ekle') + '</span></button></div>';
    }

    function removeSaved(btn) {
        var item = btn.closest('.video-item');
        var gone = document.createElement('input');
        gone.type = 'hidden';
        gone.name = 'removed_videos';
        gone.value = item.dataset.id;
        var field = item.closest('.video-field');
        field.appendChild(gone);
        item.remove();
        paint(field);
    }

    function addItem(field, name) {
        var item = document.createElement('div');
        item.className = 'video-item';
        item.innerHTML = '<span class="video-item-icon">🎬</span>' +
            '<div class="video-item-text"><b></b><small></small><progress max="1" value="0"></progress></div>' +
            '<button type="button" class="video-retry" hidden>🔄</button>' +
            '<button type="button" class="remove-row-btn">✕</button>';
        item.querySelector('b').textContent = name;
        item.querySelector('.remove-row-btn').onclick = function () { discard(item); };
        item.querySelector('.video-retry').onclick = function () { start(item); };
        item.querySelector('.video-retry').setAttribute('aria-label', t('video.retry', 'Tekrar dene'));
        field.querySelector('.video-items').appendChild(item);
        return item;
    }

    function pick(input) {
        var files = [].slice.call(input.files);
        input.value = '';              // so the same file can be chosen again
        var field = input.closest('.video-field');
        var form = field.closest('form').id === 'loadingForm' ? 'create' : 'edit';
        var room = MAX_COUNT - field.querySelectorAll('.video-item:not([data-failed])').length;
        var fitting = files.filter(function (file) {
            if (file.size <= MAX_SIZE) return true;
            window.showToast(file.name + ': ' + t('video.too_big', 'Video 2 GB sınırını aşıyor.'), 'error');
            return false;
        });
        // The first ones that fit are taken, the rest is said to be too many.
        if (fitting.length > room) window.showToast(t('video.too_many', 'Bir rapora en fazla 10 video eklenebilir.'), 'warning');
        fitting.slice(0, Math.max(0, room)).forEach(function (file) {
            var item = addItem(field, file.name);
            put(item, { file: file, form: form });
            start(item);
        });
    }

    // Colours the block: green once every video in it has arrived.
    function paint(field) {
        if (!field) return;
        var items = [].slice.call(field.querySelectorAll('.video-item'));
        var ok = items.length > 0 && items.every(function (i) {
            return uploads.has(i) ? uploads.get(i).state === 'done' : !i.hasAttribute('data-failed') && !i.hasAttribute('data-uploading');
        });
        (field.closest('.video-subsection, .detail-section') || field).classList.toggle('video-complete', ok);
        var note = field.querySelector('.video-note');
        var running = items.map(function (i) { return uploads.get(i); }).filter(function (up) { return up && up.state === 'running' && up.rec && (up.background != null || up.rec.stored === false); });
        note.hidden = !running.length;
        if (running.length) note.textContent = noteFor(running);
    }

    function noteFor(ups) {
        if (ups.some(function (up) { return up.rec.stored === false; })) return t('video.note_open', 'Video yüklenene kadar uygulamayı kapatmayın.');
        return ups.every(function (up) { return up.background; })
            ? t('video.note_background', 'Raporu şimdi kaydedebilirsiniz. Uygulama kapansa da yükleme sürer.')
            : t('video.note_resume', 'Raporu şimdi kaydedebilirsiniz. Uygulama kapanırsa yükleme durur, tekrar açınca kaldığı yerden sürer.');
    }

    function put(item, up) {
        up.state = 'running';
        up.cancelled = false;
        up.item = item;
        uploads.set(item, up);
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
        paint(item.closest('.video-field'));
        // One after another: a phone cannot open and copy ten videos at once,
        // and the server lists them in the order they were chosen.
        if (!up.rec) say(item, t('video.preparing', 'Hazırlanıyor…'), 0);
        up.prepared = preparing.then(function () { return prepare(item, up); });
        preparing = up.prepared.catch(function () {});
        up.prepared.then(function () { if (!up.cancelled) return travel(up); }).catch(function (error) {
            if (up.cancelled) return;
            up.state = 'failed';
            if (up.rec && (error.kind === 'refused' || error.kind === 'gone')) VideoUpload.drop(up.rec.id).catch(function () {});
            if (!up.item) return arrive(up, error);
            var hidden = item.querySelector('[name=video_ids]');
            if (hidden && error.kind) hidden.remove();
            if (error.kind) up.rec = null;
            item.setAttribute('data-failed', '');
            item.querySelector('progress').hidden = true;
            // A refused file is refused again; anything else is worth retrying.
            item.querySelector('.video-retry').hidden = error.kind === 'refused' || !up.file;
            say(item, error.kind === 'refused' || error.kind === 'gone' ? reason(error)
                : t('video.upload_failed', 'Yüklenemedi. Bağlantıyı kontrol edip tekrar deneyin.'));
            paint(item.closest('.video-field'));
        });
    }

    function reason(error) {
        return error.message === 'too_long' ? t('video.too_long', 'Video 15 dakikadan uzun.')
            : error.message === 'not_video' || error.kind === 'gone' ? t('video.invalid', 'Bu dosya desteklenen bir video değil.')
            : error.message;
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

    // Registers the video on the server and copies it into the browser's
    // storage. After this the report can be saved.
    async function prepare(item, up) {
        if (up.rec || up.cancelled) return;
        say(item, t('video.preparing', 'Hazırlanıyor…'), 0);
        var seconds = await secondsOf(up.file);
        if (seconds > MAX_SECONDS + 1) throw Object.assign(new Error('too_long'), { kind: 'refused' });
        if (up.cancelled) return;
        var made = await VideoUpload.call('POST', '/api/videos', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ size: up.file.size })
        });
        var rec = { id: made.id, chunk: made.chunk, size: up.file.size, file: up.file, name: up.file.name, form: up.form, created: Date.now() };
        // No room on the phone, or private browsing: only this page can send it.
        try { await VideoUpload.save(rec); } catch (e) { rec.stored = false; }
        up.rec = rec;
        if (up.cancelled) return VideoUpload.cancel(rec.id);
        hold(rec.id);
        attachId(item, rec.id);
    }

    function attachId(item, id) {
        var hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = 'video_ids';
        hidden.value = id;
        item.appendChild(hidden);
    }

    // Marks the video as shown in a form of this tab, until the tab is gone.
    function hold(id) {
        if (!navigator.locks) return Promise.resolve(true);
        return new Promise(function (resolve) {
            navigator.locks.request('video-form-' + id, { ifAvailable: true }, function (lock) {
                resolve(!!lock);
                return lock ? new Promise(function () {}) : null;
            });
        });
    }

    async function travel(up) {
        up.title = t('video.uploading_title', 'Video yükleniyor');
        up.share = 0;
        up.background = null;          // not known yet
        var watch = {
            title: up.title,
            get cancelled() { return up.cancelled; },
            background: function (yes) { up.background = yes; show(up); },
            progress: function (share) { up.share = share; up.offline = false; show(up); },
            waiting: function () { up.offline = true; show(up); }
        };
        await VideoUpload.run(up.rec, watch);
        if (up.cancelled) return;
        up.state = 'done';
        up.share = 1;
        if (up.item) {
            up.item.querySelector('progress').hidden = true;
            say(up.item, t('video.uploaded', 'Yüklendi ✓'));
            up.item.setAttribute('data-done', '');
            paint(up.item.closest('.video-field'));
        } else arrive(up);
        VideoUpload.settle(up.rec.id);
    }

    function show(up) {
        if (up.state !== 'running') return;
        if (!up.item) return bar();
        var percent = Math.floor((up.share || 0) * 100);
        say(up.item, up.offline ? t('video.waiting', 'Bağlantı bekleniyor… %{n}', { n: percent })
            : t('video.uploading', 'Yükleniyor… %{n}', { n: percent }), up.share || 0);
        paint(up.item.closest('.video-field'));
    }

    // ---- uploads whose report is already saved: a strip at the bottom ---------

    var strip = null;
    var stripTimer = null;
    function bar(result, bad) {
        if (!strip) {
            strip = document.createElement('div');
            strip.className = 'video-strip';
            strip.setAttribute('role', 'status');
            strip.innerHTML = '<b></b><small></small><progress max="1"></progress>';
            document.body.appendChild(strip);
        }
        clearTimeout(stripTimer);
        var ups = Array.from(travelling.values());
        strip.hidden = !ups.length && !result;
        strip.classList.toggle('done', !!result && !bad);
        strip.classList.toggle('bad', !!bad);
        strip.querySelector('progress').hidden = !!result;
        if (result) {
            strip.querySelector('b').textContent = result;
            strip.querySelector('small').textContent = '';
            stripTimer = setTimeout(function () { bar(); }, 6000);
        } else if (ups.length) {
            var share = ups.reduce(function (sum, up) { return sum + (up.share || 0); }, 0) / ups.length;
            var percent = Math.floor(share * 100);
            strip.querySelector('b').textContent = ups.some(function (up) { return up.offline; })
                ? t('video.waiting', 'Bağlantı bekleniyor… %{n}', { n: percent })
                : t('video.strip', 'Video yükleniyor… %{n}', { n: percent });
            strip.querySelector('small').textContent = ups.some(function (up) { return up.rec.stored === false; })
                ? t('video.note_open', 'Video yüklenene kadar uygulamayı kapatmayın.')
                : ups.some(function (up) { return up.background == null; }) ? ''
                : ups.every(function (up) { return up.background; })
                    ? t('video.strip_background', 'Uygulama kapansa da yükleme sürer.')
                    : t('video.strip_resume', 'Uygulama kapanırsa, tekrar açınca kaldığı yerden sürer.');
            strip.querySelector('progress').value = share;
        }
    }

    function arrive(up, error) {
        travelling.delete(up.rec.id);
        if (error && error.kind === 'locked') return bar();      // signed out: the next sign-in continues
        if (error) bar(reason(error), true);
        else bar(t('video.uploaded_long', 'Video yüklendi ✓'));
        document.dispatchEvent(new CustomEvent('video-arrived'));
    }

    function forget(up) {
        up.cancelled = true;
        if (up.rec) VideoUpload.cancel(up.rec.id);
    }

    function discard(item) {
        var field = item.closest('.video-field');
        forget(uploads.get(item));
        uploads.delete(item);
        item.remove();
        paint(field);
    }

    function itemsOf(form) {
        return [].slice.call(form.querySelectorAll('.video-item')).filter(function (i) { return uploads.has(i); });
    }

    // Only the short preparation is waited for, never the upload.
    async function ready(form) {
        var ups = function () { return itemsOf(form).map(function (i) { return uploads.get(i); }); };
        var unready = ups().filter(function (up) { return up.state === 'running' && !up.rec; });
        if (unready.length) {
            var btn = form.querySelector('button[type="submit"]');
            var label = btn.innerHTML;
            btn.disabled = true;
            btn.textContent = t('video.wait_submit', 'Video hazırlanıyor…');
            await Promise.all(unready.map(function (up) { return up.prepared.catch(function () {}); }));
            await sleep(0);                        // lets a failure mark its item first
            btn.innerHTML = label;
            btn.disabled = false;
        }
        if (!form.isConnected) return false;       // the dialog was closed meanwhile
        if (ups().some(function (up) { return up.state === 'failed'; })) {
            window.showToast(t('video.fix_first', 'Bir video yüklenemedi. Tekrar deneyin veya listeden kaldırın.'), 'error');
            return false;
        }
        return true;
    }

    // The report is saved: what is still uploading goes on without the form.
    function saved(form, report) {
        var left = 0;
        itemsOf(form).forEach(function (item) {
            var up = uploads.get(item);
            uploads.delete(item);
            var field = item.closest('.video-field');
            item.remove();
            paint(field);
            up.item = null;
            if (up.state === 'running') { left++; travelling.set(up.rec.id, up); }
            else VideoUpload.settle(up.rec.id);
        });
        if (!left) return;
        bar();
        window.showToast(report && report.is_draft
            ? t('video.saved_draft', 'Rapor kaydedildi. Video yüklenince müdüre gönderilecek.')
            : t('video.saved', 'Rapor kaydedildi. Video yüklenmeye devam ediyor.'), 'success');
    }

    // Form blocks replaced by a re-render leave their uploads behind.
    function pending() {
        uploads.forEach(function (up, item) {
            if (!item.isConnected) { uploads.delete(item); forget(up); }
        });
        return uploads.size > 0 || Array.from(travelling.values()).some(function (up) { return up.rec.stored === false; });
    }

    window.addEventListener('beforeunload', function (event) {
        pending();
        var fragile = function (up) { return up.state === 'running' && (!up.rec || up.rec.stored === false); };
        if (Array.from(uploads.values()).concat(Array.from(travelling.values())).some(fragile)) {
            event.preventDefault();
            event.returnValue = '';
        }
    });

    // ---- after the app was closed ---------------------------------------------

    async function resume() {
        var list;
        try { list = await VideoUpload.all(); } catch (e) { return; }
        for (var i = 0; i < list.length; i++) {
            var rec = list[i];
            var known = travelling.has(rec.id) || Array.from(uploads.values()).some(function (up) { return up.rec && up.rec.id === rec.id; });
            if (known) continue;
            try {
                var s = await VideoUpload.state(rec.id);
                if (s.attached) {
                    if (!s.missing.length) { await VideoUpload.drop(rec.id); continue; }
                    if (!rec.file) continue;
                    var up = { rec: rec, state: 'running', cancelled: false, item: null };
                    travelling.set(rec.id, up);
                    bar();
                    travel(up).catch((function (u) { return function (error) { arrive(u, error); }; })(up));
                } else if (rec.form === 'create') await restore(rec);
            } catch (error) {
                if (error.kind === 'gone' || error.kind === 'refused') await VideoUpload.drop(rec.id).catch(function () {});
            }
        }
    }

    // Chosen for a new report that was not saved: back into the empty form.
    async function restore(rec) {
        var field = document.querySelector('#loadingForm .video-field');
        if (!field || !(await hold(rec.id))) return;      // no such form, or another tab has it
        var item = addItem(field, rec.name);
        put(item, { file: rec.file, rec: rec, form: 'create' });
        attachId(item, rec.id);
        start(item);
    }

    // ---- a saved report ------------------------------------------------------

    function moving(v) { return v.status === 'uploading' || v.status === 'queued'; }

    function stateText(v) {
        if (v.status === 'uploading') return t('video.still_uploading', 'Telefondan yükleniyor…');
        if (v.status === 'queued') return t('video.processing', 'Video hazırlanıyor…');
        if (v.status === 'expired') {
            return v.sent ? t('video.expired', 'Süresi doldu, sunucudan silindi. Telegram grubunda bulabilirsiniz.')
                : t('video.expired_unsent', 'Süresi doldu, sunucudan silindi.');
        }
        if (v.status === 'failed') {
            return v.error === 'too_long' ? t('video.too_long', 'Video 15 dakikadan uzun.')
                : v.error === 'upload_lost' ? t('video.lost', 'Yükleme tamamlanmadı. Lütfen videoyu yeniden ekleyin.')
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
                : '<div class="video-blank"' + (v.poster ? ' style="background-image:url(\'' + esc(v.poster) + '\')"' : '') + '><span>' + (moving(v) ? '⏳' : '🎬') + '</span></div>';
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
        if (videos.some(moving)) setTimeout(function () { follow(report); }, 4000);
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
        if (report.videos.some(moving)) setTimeout(function () { follow(report); }, 4000);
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

    window.VideoField = { keep: keep, html: html, pick: pick, removeSaved: removeSaved, ready: ready, saved: saved, pending: pending, section: section };

    // The create form's block is part of the page itself.
    function mount() {
        [].forEach.call(document.querySelectorAll('[data-video-field]'), function (el) { el.outerHTML = html([]); });
        resume();
        window.addEventListener('online', resume);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();
