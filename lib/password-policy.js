'use strict';

// =============================================================================
// The one rule every password in this app has to pass — used by
// scripts/set_password.js and by the first-install seeding in database.js, so
// the two can never disagree about what "too weak" means.
//
// It exists because every account used to be "<username>123", and that exact
// pattern is written in this repository's history for anyone to read.
// =============================================================================

const MIN_LENGTH = 10;

/**
 * Returns null when the password is acceptable, otherwise a sentence (English
 * and Arabic) saying what is wrong with it.
 */
function checkPassword(username, password) {
    const p = String(password == null ? '' : password);
    const u = String(username == null ? '' : username).trim().toLowerCase();

    if (p.length < MIN_LENGTH) {
        return `Too short: use at least ${MIN_LENGTH} characters. / قصيرة جدًا: ${MIN_LENGTH} أحرف على الأقل.`;
    }
    if (/^\d+$/.test(p)) {
        return 'Digits only is too easy to guess. / الأرقام وحدها سهلة التخمين.';
    }
    if (u && p.toLowerCase().includes(u)) {
        return 'It must not contain the username. / يجب ألّا تحتوي على اسم المستخدم.';
    }
    if (/^(.)\1+$/.test(p)) {
        return 'One character repeated is too easy to guess. / تكرار حرف واحد سهل التخمين.';
    }
    return null;
}

module.exports = { checkPassword, MIN_LENGTH };
