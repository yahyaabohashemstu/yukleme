// ============================================================================
// photos.js — several photos chosen at once, for every report form.
//
// Each photo gets a row of its own, as if they had been added one by one, so
// any single one can be taken out again. The form still sends them itself.
// ============================================================================
(function () {
    'use strict';

    var MAX_SIZE = 25 * 1024 * 1024;   // both as in server.js
    var MAX_COUNT = 30;                // new photos in one save

    function say(key, fallback, type, name) {
        var text = window.i18n && window.i18n.t ? window.i18n.t(key, fallback) : fallback;
        window.showToast((name ? name + ': ' : '') + text, type);
    }

    function give(input, files) {
        var box = new DataTransfer();
        files.forEach(function (file) { box.items.add(file); });
        input.files = box.files;       // does not fire "change" again
    }

    document.addEventListener('change', function (event) {
        var input = event.target;
        if (!input.matches || !input.matches('input[type=file][name=photos]') || !input.files.length) return;
        try { new DataTransfer(); } catch (e) { return; }   // old browser: they stay together in one row

        var others = 0;
        input.form.querySelectorAll('input[type=file][name=photos]').forEach(function (el) {
            if (el !== input) others += el.files.length;
        });
        var chosen = [].slice.call(input.files);
        var files = chosen.filter(function (file) {
            if (file.size <= MAX_SIZE) return true;
            say('photo.too_big', 'Resim 25 MB sınırını aşıyor.', 'error', file.name);
            return false;
        });
        if (files.length > MAX_COUNT - others) {
            say('photo.too_many', 'Bir kerede en fazla 30 resim eklenebilir.', 'warning');
            files = files.slice(0, Math.max(0, MAX_COUNT - others));
        }
        if (files.length === 1 && chosen.length === 1) return;

        give(input, files.slice(0, 1));
        var table = input.closest('#photosTableBody');
        var list = table || input.closest('.upload-row').parentElement;
        files.slice(1).forEach(function (file) {
            if (table) window.addPhotoRow(); else window.addEditPhotoRow('photos');
            give(list.lastElementChild.querySelector('input[type=file]'), [file]);
        });
    });

    // An empty row is sent as an empty file, and the server counts it.
    document.addEventListener('formdata', function (event) {
        var photos = event.formData.getAll('photos');
        event.formData.delete('photos');
        photos.forEach(function (file) { if (file.name) event.formData.append('photos', file); });
    });
})();
