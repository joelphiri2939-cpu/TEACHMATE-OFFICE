/*!
 * TeachMate Office: Student Homework controller
 * File: homework/homework.js          Version 1.0.0
 *
 * This file COORDINATES the student homework experience. It does not talk to
 * Firebase, Render or R2 itself. Everything privileged goes through the
 * `services` object that the Office page hands in (see CONTRACT below), so the
 * controller can never initialise a second Firebase app, never holds R2 keys,
 * and never decides authorisation. The server and Firestore rules do that.
 *
 * What lives here:
 *   - mount / unmount lifecycle, account-change protection
 *   - sign-in and "forgot password" screens (the student gate)
 *   - dashboard (status per assignment), assignment viewer, built-in question
 *     renderers (later components can replace any of them with register())
 *   - local-first answers (IndexedDB), debounced server sync with backoff + jitter
 *   - idempotent submission: pending / unknown / confirmed, never a false "Submitted"
 *
 * Plain DOM, no framework, no build step. Scoped styles: homework.css.
 *
 * ──────────────────────────────── CONTRACT ────────────────────────────────
 * window.TMHomework.mount({
 *   container: Element | id string,
 *   services: { auth, data, submissions, storage?, clock?, log? },
 *   // Optional hints, always checked against services.auth.currentIdentity():
 *   identity: { uid, role:'student', schoolId, studentId, classId }
 * }) -> Promise<{ unmount() }>
 *
 * services.auth
 *   currentIdentity() -> identity | null     identity comes from the signed token
 *                        { uid, role, schoolId, studentId, classId,
 *                          name, className, schoolName }
 *   onChange(cb) -> unsubscribe              cb(identity | null)
 *   refresh() -> Promise                     optional: refresh an expired token
 *   signIn({ schoolCode, studentLoginId, password }) -> Promise<identity>
 *   requestReset({ schoolCode, studentLoginId, verification }) -> Promise<{ ticket }>
 *   completeReset({ ticket, newPassword }) -> Promise
 *   signOut() -> Promise
 *
 * services.data                                (learner-safe, read only)
 *   listAssignments({ limit, cursor }) -> Promise<{ items:[assignment], next }>
 *   getAssignment(id) -> Promise<assignment>
 *   getResource(assignmentId, resourceId) -> Promise<Blob>
 *   getDiagram(assignmentId, packageResourceId) -> Promise<{ package, imageBlob, diagram }>
 *
 * services.submissions
 *   listMine() -> Promise<[{ assignmentId, submissionId, status, receivedAt, late,
 *                            feedbackReleased, score, feedback }]>
 *   loadDraft(assignmentId) -> Promise<{ revision, answers, updatedAt } | null>
 *   saveDraft(assignmentId, { baseRevision, assignmentRevision, answers })
 *                                            -> Promise<{ revision }>   (code 'conflict' if stale)
 *   submit(assignmentId, { submissionId, assignmentRevision, answers })
 *                                            -> Promise<{ submissionId, receivedAt, status, late }>
 *   getSubmission(assignmentId, submissionId) -> Promise<receipt | null>
 *
 * Errors thrown by services should carry `.code`:
 *   offline | network | server | rate_limited   -> retryable
 *   auth                                         -> session expired, sign in again
 *   forbidden | not_found | invalid | closed | expired | conflict | corrupt -> not retried
 *
 * Assignment record = the published learner-safe record from the teacher app
 * (id, title, subject, className, instructions, dueAt, allowLate, lateNote,
 *  status, revision, totalMarks, questions[], attachments[], resources{}).
 * Answers are keyed by question position: { "0": ..., "1": ... }.
 * ───────────────────────────────────────────────────────────────────────────
 */
(function (global) {
  'use strict';

  var VERSION = '1.0.0';
  var SYNC_DELAY = 1500;            // ms after the last keystroke before syncing
  var LOCAL_DELAY = 250;            // ms before writing to IndexedDB
  var BACKOFF_BASE = 1500, BACKOFF_MAX = 30000, MAX_AUTO_RETRIES = 8;
  var PAGE = 20;
  var MIN_PASSWORD = 8;
  var RETRYABLE = { offline: 1, network: 1, server: 1, rate_limited: 1, timeout: 1 };

  /* ═══ 1. Small utilities ═══════════════════════════════════════════════ */

  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.keys(v).forEach(function (d) { node.dataset[d] = v[d]; });
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    });
    for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }
  // Render teacher-authored instructions as safe, readable plain text.
  // Decode HTML entities first, then remove markup without ever injecting HTML.
  function instructionText(value) {
    if (value == null) return '';
    var decoder = document.createElement('textarea');
    decoder.innerHTML = String(value);
    var text = decoder.value;
    text = text
      .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, '')
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/(?:div|p|li|h[1-6]|section|article|blockquote)\s*>/gi, '\n')
      .replace(/<\s*(?:div|p|li|h[1-6]|section|article|blockquote)\b[^>]*>/gi, '')
      .replace(/<\/?[a-z][^>]*>/gi, '');
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function append(node, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { append(node, k); }); return; }
    node.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function randomId(prefix) {
    var id;
    try {
      if (global.crypto && global.crypto.randomUUID) id = global.crypto.randomUUID();
      else {
        var b = new Uint8Array(16); global.crypto.getRandomValues(b);
        id = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
      }
    } catch (e) { id = String(Date.now()) + Math.random().toString(16).slice(2); }
    return (prefix || '') + id;
  }
  function backoff(attempt) {
    var cap = Math.min(BACKOFF_MAX, BACKOFF_BASE * Math.pow(2, attempt));
    return Math.round(cap * (0.5 + Math.random() * 0.5));   // jitter
  }
  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

  var dateFmt;
  function fmtDate(iso) {
    var t = new Date(iso);
    if (isNaN(t.getTime())) return 'No due date';
    try {
      dateFmt = dateFmt || new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      return dateFmt.format(t);
    } catch (e) { return t.toLocaleString(); }
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    return n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
  }

  /* Normalise anything thrown by a service into { code, message, retryable }. */
  function classify(err) {
    var code = err && err.code ? String(err.code) : '';
    if (!code) code = (global.navigator && global.navigator.onLine === false) ? 'offline' : 'network';
    var message = (err && err.message) || '';
    // photo failures carry the exact reason (checksum, storage, limit ...): never flatten them to a generic message
    if (err && err.photo && message) return { code: code, retryable: !!RETRYABLE[code], message: message };
    var friendly = {
      not_ready: 'The student submission service is not enabled on Render yet.',
      offline: 'You are offline.',
      network: 'The connection dropped. Try again in a moment.',
      server: 'The school server is busy. Please try again in a moment.',
      timeout: 'The request took too long. Please try again.',
      rate_limited: 'Too many requests. Please wait a moment.',
      auth: 'Your session has ended. Please sign in again.',
      forbidden: 'You do not have access to this.',
      not_found: 'This could not be found. It may have been removed.',
      closed: 'This homework is closed.',
      expired: 'This link expired. Please try again.',
      conflict: 'Your answers changed on another device.',
      invalid: message || 'Something in the request was not accepted.',
      corrupt: 'This content is damaged and cannot be shown.'
    };
    return { code: code, retryable: !!RETRYABLE[code], message: friendly[code] || message || 'Something went wrong. Please try again.' };
  }

  /* ═══ 2. Local storage (IndexedDB, per student) ════════════════════════
     Answers and pending submissions are kept on the device so a refresh,
     crash or lost connection never loses work. Keys include the uid and the
     school, so a different account on the same phone never sees them.        */

  function createLocalStore(namespace, external) {
    var memory = {};
    var dbPromise = null;
    var usable = true;

    if (external && typeof external.get === 'function') {
      return {
        persistent: true,
        close: function () {},
        get: function (k) { return Promise.resolve(external.get(namespace + k)); },
        put: function (k, v) { return Promise.resolve(external.put(namespace + k, v)); },
        remove: function (k) { return Promise.resolve(external.remove(namespace + k)); }
      };
    }
    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise(function (resolve, reject) {
        if (!global.indexedDB) return reject(new Error('no indexedDB'));
        var req;
        try { req = global.indexedDB.open('tm-office-homework', 1); } catch (e) { return reject(e); }
        req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
        req.onsuccess = function () { var db = req.result; db.onversionchange = function () { db.close(); dbPromise = null; }; resolve(db); };
        req.onerror = function () { reject(req.error); };
        req.onblocked = function () { reject(new Error('blocked')); };
      }).catch(function (e) { usable = false; throw e; });
      return dbPromise;
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction('kv', mode), out;
          try { out = fn(tx.objectStore('kv')); } catch (e) { return reject(e); }
          tx.oncomplete = function () { resolve(out && 'result' in out ? out.result : undefined); };
          tx.onerror = tx.onabort = function () { reject(tx.error || new Error('storage failed')); };
        });
      });
    }
    return {
      get persistent() { return usable; },
      close: function () { if (dbPromise) dbPromise.then(function (db) { db.close(); }).catch(function () {}); dbPromise = null; },
      get: function (k) {
        return run('readonly', function (s) { return s.get(namespace + k); }).catch(function () { return memory[k]; });
      },
      put: function (k, v) {
        memory[k] = v;
        return run('readwrite', function (s) { s.put(v, namespace + k); }).catch(function () { /* memory copy kept */ });
      },
      remove: function (k) {
        delete memory[k];
        return run('readwrite', function (s) { s.delete(namespace + k); }).catch(function () {});
      }
    };
  }

  /* ═══ 3. Question helpers ══════════════════════════════════════════════ */

  var TYPE_LABEL = {
    multiple_choice: 'Choose one', multiple_select: 'Choose all that apply', short_answer: 'Short answer',
    long_answer: 'Written response', true_false: 'True or false', fill_blank: 'Fill in the blank',
    diagram: 'Diagram', matching: 'Matching', ordering: 'Put in order', numerical: 'Number', paper_question: 'Past paper answer'
  };

  function isAnswered(q, v) {
    if (v == null) return false;
    switch (q.type) {
      case 'multiple_choice': return typeof v === 'number';
      case 'multiple_select': return Array.isArray(v) && v.length > 0;
      case 'true_false': return v === 'true' || v === 'false';
      case 'matching': return Array.isArray(v) && v.length === (q.left || []).length && v.every(function (x) { return typeof x === 'number' && x >= 0; });
      case 'ordering': return Array.isArray(v) && v.length === (q.items || []).length;
      default:
        if (v && typeof v === 'object' && !Array.isArray(v)) return norm(v.text || '') !== '' || (Array.isArray(v.photos) && v.photos.length > 0) || (v.choices && typeof v.choices === 'object' && Object.keys(v.choices).length > 0);
        return typeof v === 'string' && norm(v) !== '';
    }
  }
  var PHOTO_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
  var PHOTO_QUESTION_TYPES = { short_answer: true, long_answer: true, fill_blank: true, numerical: true, paper_question: true };
  function cleanAnswers(assignment, answers) {
    var out = {};
    (assignment.questions || []).forEach(function (q, i) {
      var v = answers && answers[String(i)];
      if (v == null) return;
      if (q.type === 'multiple_choice' && typeof v === 'number') out[i] = v;
      else if (q.type === 'multiple_select' && Array.isArray(v)) out[i] = v.filter(function (x) { return typeof x === 'number'; });
      else if ((q.type === 'matching' || q.type === 'ordering') && Array.isArray(v)) out[i] = v.filter(function (x) { return typeof x === 'number'; });
      else if (typeof v === 'string') out[i] = v.slice(0, 20000);
      else if (PHOTO_QUESTION_TYPES[q.type] && v && typeof v === 'object' && !Array.isArray(v)) {
        var text = typeof v.text === 'string' ? v.text.slice(0, 20000) : '';
        var photos = Array.isArray(v.photos) ? v.photos.filter(function (id) { return typeof id === 'string' && PHOTO_ID_PATTERN.test(id); }).slice(0, photoLimit(q.type)) : [];
        var choices = {};
        if (q.type === 'paper_question' && v.choices && typeof v.choices === 'object' && !Array.isArray(v.choices)) {
          Object.keys(v.choices).forEach(function (pk) {
            var part = (q.parts || [])[Number(pk)];
            if (/^[0-9]{1,3}$/.test(pk) && part && part.choice && /^[A-E]$/.test(String(v.choices[pk]))) choices[String(Number(pk))] = String(v.choices[pk]);
          });
        }
        if (text || photos.length || Object.keys(choices).length) {
          out[i] = { text: text, photos: Array.from(new Set(photos)) };
          if (Object.keys(choices).length) out[i].choices = choices;
        }
      }
    });
    return out;
  }

  // Every photo id referenced anywhere in a set of answers.
  function allPhotoIds(answers) {
    return Object.keys(answers || {}).reduce(function (all, k) { return all.concat(answerPhotoIds(answers[k])); }, []);
  }
  // The copy of the answers that may be saved to the school before hand-in: the server only knows photos
  // that were uploaded, so photos still waiting on this device are left out (the typed text always goes).
  function withoutPhotos(answers, keep) {
    var out = {};
    Object.keys(answers || {}).forEach(function (k) {
      var v = answers[k];
      if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray(v.photos)) { out[k] = v; return; }
      var photos = v.photos.filter(function (id) { return keep.indexOf(id) >= 0; });
      var hasChoices = v.choices && typeof v.choices === 'object' && Object.keys(v.choices).length > 0;
      if (photos.length || hasChoices) { out[k] = { text: String(v.text || ''), photos: photos }; if (hasChoices) out[k].choices = v.choices; }
      else if (v.text) out[k] = String(v.text);
    });
    return out;
  }
  function union(a, b) { return Array.from(new Set((a || []).concat(b || []))); }

  /* ═══ Photo preparation ════════════════════════════════════════════════ */
  var PHOTO_MAX = 3 * 1024 * 1024, PHOTO_SOURCE_MAX = 25 * 1024 * 1024;
  function sniffImage(bytes) {
    var b = new Uint8Array(bytes, 0, Math.min(12, bytes.byteLength));
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    return '';
  }
  // Camera photos are often larger than 3 MB, so those (only those) are resized to a readable JPEG.
  function shrinkImage(blob) {
    return new Promise(function (resolve, reject) {
      var url = global.URL.createObjectURL(blob), img = new global.Image();
      var fail = function () { global.URL.revokeObjectURL(url); reject(new Error('This photo is larger than 3 MB and could not be made smaller. Take it again at a lower resolution.')); };
      img.onerror = fail;
      img.onload = function () {
        var attempts = [[2400, 0.85], [2000, 0.8], [1600, 0.75]];
        (function next(i) {
          if (i >= attempts.length) return fail();
          var scale = Math.min(1, attempts[i][0] / Math.max(img.naturalWidth, img.naturalHeight));
          var canvas = global.document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
          var g = canvas.getContext('2d');
          g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
          g.drawImage(img, 0, 0, canvas.width, canvas.height);   // the browser applies the camera orientation
          canvas.toBlob(function (out) {
            if (!out || out.size > PHOTO_MAX) return next(i + 1);
            global.URL.revokeObjectURL(url); resolve(out);
          }, 'image/jpeg', attempts[i][1]);
        })(0);
      };
      img.src = url;
    });
  }
  // Read the whole file now and keep our own copy: a picked file can become unreadable later on some phones.
  function preparePhoto(file) {
    if (!file || !file.size) return Promise.reject(new Error('That file is empty.'));
    if (file.size > PHOTO_SOURCE_MAX) return Promise.reject(new Error('That file is too large. Choose a photo smaller than 25 MB.'));
    return file.arrayBuffer().then(function (bytes) {
      var type = sniffImage(bytes);
      if (!type) throw new Error('Use a JPEG, PNG or WebP photo.');
      var copy = new global.Blob([bytes], { type: type });
      return copy.size > PHOTO_MAX ? shrinkImage(copy) : copy;
    }, function () { throw new Error('That photo could not be read. Choose it again.'); });
  }
  function sha256Hex(blob) {
    if (!global.crypto || !global.crypto.subtle) return Promise.resolve('');
    return blob.arrayBuffer().then(function (buf) { return global.crypto.subtle.digest('SHA-256', buf); }).then(function (digest) {
      return Array.prototype.map.call(new Uint8Array(digest), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  var PHOTO_STATUS = {
    local: 'Saved · Uploads before hand-in', registering: 'Preparing upload…', uploading: 'Uploading…',
    verifying: 'Checking the upload…', verified: 'Uploaded and checked', failed: 'Upload failed · Saved on this device'
  };

  /* ═══ 4. Controller ═══════════════════════════════════════════════════ */

  var registry = {};     // later components: register('question:diagram', fn), register('diagram', fn)
  var current = null;    // the one active controller

  function Controller(options) {
    var c = this;
    c.root = options.root;
    c.svc = options.services;
    c.generation = 0;          // bumped on every account change / unmount, stale async work checks it
    c.alive = true;
    c.cleanups = [];
    c.timers = {};
    c.inflight = {};
    c.objectUrls = [];
    c.identity = null;
    c.store = null;
    c.online = global.navigator ? global.navigator.onLine !== false : true;
    c.state = { assignments: [], next: null, subs: {}, loaded: false, error: null, loading: false, tab: 'todo', drafts: {} };
    c.attempt = null;
    c.view = 'boot';
    c.gate = { mode: 'signin', notice: null, busy: false };
  }

  var P = Controller.prototype;

  P.listen = function (target, evt, fn, opts) {
    target.addEventListener(evt, fn, opts);
    this.cleanups.push(function () { target.removeEventListener(evt, fn, opts); });
  };
  P.later = function (name, ms, fn) {
    var c = this; clearTimeout(c.timers[name]);
    c.timers[name] = setTimeout(function () { delete c.timers[name]; if (c.alive) fn(); }, ms);
  };
  P.cancel = function (name) { clearTimeout(this.timers[name]); delete this.timers[name]; };
  P.log = function (where, err) {
    var info = classify(err);
    try {
      if (this.svc.log) this.svc.log({ where: where, code: info.code });
      else console.error('[TMHomework]', where, info.code);   // never log answers or tokens
    } catch (e) { /* logging must never throw */ }
  };
  P.now = function () { return this.svc.clock && this.svc.clock.now ? this.svc.clock.now() : Date.now(); };

  // Run an async job that is thrown away if the account changed or the page unmounted meanwhile.
  P.guard = function (promise) {
    var c = this, g = c.generation;
    return promise.then(function (v) {
      if (!c.alive || g !== c.generation) { var e = new Error('stale'); e.stale = true; throw e; }
      return v;
    }, function (err) {
      if (!c.alive || g !== c.generation) { var e = new Error('stale'); e.stale = true; throw e; }
      throw err;
    });
  };
  // One request per key at a time (stops duplicate taps and double loads).
  P.once = function (key, fn) {
    var c = this;
    if (c.inflight[key]) return c.inflight[key];
    var p = Promise.resolve().then(fn);
    c.inflight[key] = p;
    var done = function () { if (c.inflight[key] === p) delete c.inflight[key]; };
    p.then(done, done);
    return p;
  };
  // Call a service; on an expired session try one refresh, then once more.
  P.call = function (fn) {
    var c = this;
    return c.guard(Promise.resolve().then(fn)).catch(function (err) {
      if (err.stale) throw err;
      if (classify(err).code === 'auth' && c.svc.auth.refresh) {
        return c.guard(Promise.resolve().then(function () { return c.svc.auth.refresh(); })).then(function () { return c.guard(Promise.resolve().then(fn)); });
      }
      throw err;
    }).catch(function (err) {
      if (!err.stale && classify(err).code === 'auth') c.sessionEnded();
      throw err;
    });
  };

  /* ── lifecycle ─────────────────────────────────────────────────────── */

  P.start = function (hint) {
    var c = this;
    c.listen(global, 'online', function () { c.setOnline(true); });
    c.listen(global, 'offline', function () { c.setOnline(false); });
    c.listen(global.document, 'visibilitychange', function () { if (global.document.visibilityState === 'hidden') c.flushNow(); });
    c.listen(global, 'pagehide', function () { c.flushNow(); });
    var off = c.svc.auth.onChange && c.svc.auth.onChange(function (identity) { c.onAuthChange(identity); });
    if (typeof off === 'function') c.cleanups.push(off);

    var identity = c.svc.auth.currentIdentity();
    if (identity) {
      var problem = checkIdentity(identity, hint);
      if (problem) { c.showFatal(problem); return Promise.resolve(); }
      return c.enter(identity);
    }
    c.showGate('signin');
    return Promise.resolve();
  };

  function checkIdentity(identity, hint) {
    if (!identity || identity.role !== 'student') return 'This page is for students. Please sign in with your student ID.';
    if (!identity.uid || !identity.schoolId || !identity.studentId) return 'Your account is missing school information. Please ask your teacher for help.';
    if (!identity.classId) return 'Your account is not linked to a class yet. Please ask your teacher for help.';
    if (hint && hint.uid && hint.uid !== identity.uid) return 'This session does not match the signed-in account. Please sign in again.';
    return null;
  }

  P.onAuthChange = function (identity) {
    var c = this;
    if (!c.alive) return;
    var currentUid = c.identity && c.identity.uid;
    if (identity && currentUid && identity.uid === currentUid) { c.identity = identity; return; }
    if (!identity && !currentUid) return;
    // Different account or signed out: drop everything that belongs to the old one.
    c.teardownSession();
    if (!identity) { c.showGate('signin', 'You have been signed out.'); return; }
    var problem = checkIdentity(identity);
    if (problem) c.showFatal(problem); else c.enter(identity);
  };

  P.sessionEnded = function () {
    var c = this;
    if (c.view === 'gate') return;
    c.flushLocalOnly();
    c.teardownSession(true);
    c.showGate('signin', 'Your session has ended. Sign in again. Your answers are saved on this device.');
  };

  P.teardownSession = function (keepStore) {
    var c = this;
    c.generation++;
    Object.keys(c.timers).forEach(function (k) { clearTimeout(c.timers[k]); });
    c.timers = {}; c.inflight = {};
    c.releaseUrls();
    c.attempt = null;
    c.state = { assignments: [], next: null, subs: {}, loaded: false, error: null, loading: false, tab: 'todo', drafts: {} };
    c.identity = null;
    if (c.store && c.store.close) c.store.close();
    c.store = null;
  };

  P.enter = function (identity) {
    var c = this;
    c.identity = identity;
    c.store = createLocalStore(identity.uid + ':' + identity.schoolId + ':', c.svc.storage);
    c.view = 'list';
    c.render();
    c.pollNotifications();
    return c.loadList(true).then(function () { return c.resumePending(); }).catch(function () {});
  };

  P.destroy = function () {
    var c = this;
    if (!c.alive) return;
    c.flushLocalOnly();
    c.alive = false; c.generation++;
    Object.keys(c.timers).forEach(function (k) { clearTimeout(c.timers[k]); });
    c.cleanups.splice(0).forEach(function (fn) { try { fn(); } catch (e) {} });
    c.releaseUrls();
    if (c.store && c.store.close) c.store.close();
    clear(c.root);
    c.root.classList.remove('tmhw');
    c.root.removeAttribute('aria-busy');
  };

  P.releaseUrls = function () {
    this.objectUrls.splice(0).forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
  };
  P.urlFor = function (blob) {
    var u = URL.createObjectURL(blob); this.objectUrls.push(u); return u;
  };

  P.setOnline = function (on) {
    var c = this;
    c.online = on;
    c.paintBanner();
    if (on) {
      c.resumePending();
      if (c.attempt && c.attempt.dirty) c.syncSoon(300);
      if (c.view === 'list' && c.state.error) c.loadList(true).catch(function () {});
    } else if (c.attempt) c.setSave('offline');
  };

  /* ── data: list ───────────────────────────────────────────────────── */

  P.loadList = function (reset) {
    var c = this;
    if (c.state.loading) return c.inflight.list || Promise.resolve();
    c.state.loading = true; c.state.error = null;
    if (reset) { c.state.next = null; }
    c.paintList();
    var cursor = reset ? null : c.state.next;
    return c.once('list', function () {
      return Promise.all([
        c.call(function () { return c.svc.data.listAssignments({ limit: PAGE, cursor: cursor }); }),
        reset ? c.call(function () { return c.svc.submissions.listMine(); }).catch(function (e) { if (e.stale) throw e; return null; }) : Promise.resolve(null)
      ]);
    }).then(function (res) {
      var page = res[0] || { items: [], next: null };
      var items = (page.items || []).filter(function (a) { return a && a.id && (a.status === 'published' || a.status === 'closed'); });
      c.state.assignments = reset ? items : c.state.assignments.concat(items);
      c.state.next = page.next || null;
      if (res[1]) {
        c.state.subs = {};
        res[1].forEach(function (s) { c.state.subs[s.assignmentId] = s; });
      }
      c.state.loaded = true; c.state.loading = false;
      return c.loadLocalDraftFlags().then(function () { c.paintList(); });
    }).catch(function (err) {
      c.state.loading = false;
      if (err.stale) return;
      c.log('list', err);
      c.state.error = classify(err);
      c.paintList();
    });
  };

  P.loadLocalDraftFlags = function () {
    var c = this, store = c.store;
    if (!store) return Promise.resolve();
    return Promise.all(c.state.assignments.map(function (a) {
      return store.get('draft:' + a.id).then(function (d) { c.state.drafts[a.id] = !!(d && d.answers && Object.keys(d.answers).length); }).catch(function () {});
    }));
  };

  /* Status shown on a card. Server data decides; device state only adds "in progress". */
  P.statusOf = function (a) {
    var sub = this.state.subs[a.id];
    if (sub && (sub.status === 'marked' && sub.feedbackReleased)) return { key: 'marked', label: 'Marked' };
    if (sub && sub.submissionId && (sub.status === 'submitted' || sub.status === 'marked' || sub.status === 'awaiting_marking')) return { key: 'submitted', label: 'Submitted · awaiting marking' };
    if (a.status === 'closed') return { key: 'closed', label: 'Closed' };
    var due = new Date(a.dueAt).getTime();
    var late = isFinite(due) && this.now() > due;
    if (late) return { key: 'pastdue', label: a.allowLate ? 'Past due · late work accepted' : 'Past due' };
    if (this.state.drafts[a.id]) return { key: 'progress', label: 'In progress' };
    return { key: 'new', label: 'Not started' };
  };

  /* ═══ 5. Rendering: shell, gate, list ════════════════════════════════ */

  P.render = function () {
    var c = this;
    clear(c.root);
    c.root.classList.add('tmhw');
    c.banner = h('div', { class: 'tmhw-banner', role: 'status', 'aria-live': 'polite' });
    if (c.view === 'gate') c.root.appendChild(c.gateNode());
    else if (c.view === 'fatal') c.root.appendChild(c.fatalNode());
    else {
      c.root.appendChild(c.headerNode());
      c.root.appendChild(c.banner);
      c.body = h('div', { class: 'tmhw-body' });
      c.root.appendChild(c.body);
      if (c.view === 'list') c.paintList(); else if (c.view === 'viewer') c.paintViewer();
    }
    c.paintBanner();
  };

  P.paintBanner = function () {
    var c = this;
    if (!c.banner) return;
    clear(c.banner);
    c.banner.hidden = c.online;
    if (!c.online) c.banner.appendChild(h('span', { text: 'You are offline. Your answers are saved on this device and will be sent when you reconnect.' }));
  };

  P.showGate = function (mode, notice) {
    this.view = 'gate'; this.gate = { mode: mode, notice: notice ? { kind: 'info', text: notice } : null, busy: false, ticket: null, form: {} };
    this.render();
  };
  P.showFatal = function (message) { this.view = 'fatal'; this.fatalMessage = message; this.render(); };

  P.fatalNode = function () {
    var c = this;
    return h('div', { class: 'tmhw-gate' },
      h('div', { class: 'tmhw-card tmhw-center' },
        h('h1', { class: 'tmhw-h1', text: 'We cannot open homework' }),
        h('p', { class: 'tmhw-muted', text: c.fatalMessage }),
        c.svc.auth.signOut ? h('button', { class: 'tmhw-btn tmhw-btn-primary', type: 'button', onclick: function () { c.signOut(); } }, 'Sign out') : null));
  };

  P.headerNode = function () {
    var c = this, id = c.identity || {};
    var initial = norm(id.name).charAt(0).toUpperCase() || 'S';
    return h('header', { class: 'tmhw-top' },
      h('div', { class: 'tmhw-brand' },
        h('span', { class: 'tmhw-avatar', 'aria-hidden': 'true', text: initial }),
        h('div', null,
          h('strong', { class: 'tmhw-name', text: id.name || 'Student' }),
          h('span', { class: 'tmhw-sub', text: [id.className, id.schoolName].filter(Boolean).join(' · ') }))),
      h('div', { class: 'tmhw-top-actions' }, c.bellNode(),
        h('button', { class: 'tmhw-btn tmhw-btn-ghost tmhw-btn-sm', type: 'button', onclick: function () { c.signOut(); } }, 'Sign out')));
  };

  P.signOut = function () {
    var c = this;
    c.flushLocalOnly();
    return Promise.resolve(c.svc.auth.signOut && c.svc.auth.signOut()).catch(function () {}).then(function () {
      if (c.alive && c.identity) { c.teardownSession(); c.showGate('signin', 'You are signed out.'); }
    });
  };

  /* ── gate: sign in / forgot password ─────────────────────────────── */

  P.gateNode = function () {
    var c = this, g = c.gate;
    var wrap = h('div', { class: 'tmhw-gate' });
    var card = h('div', { class: 'tmhw-card' });
    wrap.appendChild(h('div', { class: 'tmhw-gate-art', 'aria-hidden': 'true' }, artSvg()));
    wrap.appendChild(card);
    var notice = h('div', { class: 'tmhw-notice' + (g.notice ? ' tmhw-notice-' + g.notice.kind : ''), role: 'status', 'aria-live': 'polite', hidden: !g.notice }, g.notice ? g.notice.text : '');
    function say(kind, text) { g.notice = text ? { kind: kind, text: text } : null; notice.className = 'tmhw-notice' + (text ? ' tmhw-notice-' + kind : ''); notice.hidden = !text; notice.textContent = text || ''; }
    function field(id, label, opts) {
      opts = opts || {};
      var input = h('input', { class: 'tmhw-input', id: 'tmhw-' + id, name: id, type: opts.type || 'text', autocomplete: opts.auto || 'off', autocapitalize: 'none', spellcheck: 'false', inputmode: opts.inputmode, maxlength: opts.max || 60, value: (g.form && g.form[id]) || '' });
      input.addEventListener('input', function () { g.form = g.form || {}; g.form[id] = input.value; });
      var box = h('div', { class: 'tmhw-field' }, h('label', { for: 'tmhw-' + id, text: label }), input, opts.hint ? h('span', { class: 'tmhw-hint', text: opts.hint }) : null);
      return { box: box, input: input };
    }
    function busy(btn, on, label) { g.busy = on; btn.disabled = on; btn.textContent = on ? 'Please wait…' : label; }

    function verificationRow(box, button) {
      var row = h('div', { class: 'tmhw-verify-row' }, box, button);
      row.style.cssText = 'display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;';
      box.style.flex = '1 1 190px';
      button.style.cssText = 'min-height:44px;padding:0 14px;white-space:nowrap;';
      return row;
    }
    function verifySchool(codeInput, button, messageNode) {
      var value = norm(codeInput.value).toUpperCase();
      if (!value) { messageNode.textContent = 'Enter your school code first.'; return; }
      if (!c.svc.auth.verifySchoolCode) { messageNode.textContent = 'School verification is not available. Please try again later.'; return; }
      button.disabled = true; button.textContent = 'Checking…'; messageNode.textContent = '';
      c.call(function () { return c.svc.auth.verifySchoolCode(value); }).then(function (result) {
        if (!c.alive || norm(codeInput.value).toUpperCase() !== value) return;
        g.verifiedSchool = { code: value, id: result.school.id, name: result.school.name };
        g.verifiedStudent = null;
        messageNode.textContent = 'Verified: ' + result.school.name;
        messageNode.className = 'tmhw-hint tmhw-verify-ok'; messageNode.style.color = '#087443';
      }).catch(function (err) {
        g.verifiedSchool = null; g.verifiedStudent = null;
        var info = classify(err);
        messageNode.textContent = info.code === 'rate_limited' ? info.message : (info.retryable ? info.message : 'We could not verify an active school with that code.');
        messageNode.className = 'tmhw-hint tmhw-verify-error'; messageNode.style.color = '#a3271a';
      }).finally(function () { button.disabled = false; button.textContent = 'Verify school'; });
    }
    function verifyStudent(codeInput, idInput, button, messageNode) {
      var codeValue = norm(codeInput.value).toUpperCase(), idValue = norm(idInput.value);
      if (!g.verifiedSchool || g.verifiedSchool.code !== codeValue) { messageNode.textContent = 'Verify the school code first.'; return; }
      if (!idValue) { messageNode.textContent = 'Enter your Student ID first.'; return; }
      if (!c.svc.auth.verifyStudentId) { messageNode.textContent = 'Student verification is not available. Please try again later.'; return; }
      button.disabled = true; button.textContent = 'Checking…'; messageNode.textContent = '';
      c.call(function () { return c.svc.auth.verifyStudentId(codeValue, idValue); }).then(function (result) {
        if (!c.alive || norm(codeInput.value).toUpperCase() !== codeValue || norm(idInput.value) !== idValue) return;
        g.verifiedStudent = { code: codeValue, id: idValue, student: result.student };
        messageNode.textContent = 'Student verified: ' + result.student.name + (result.student.activated ? ' · Account activated' : ' · Account not yet activated');
        messageNode.className = 'tmhw-hint tmhw-verify-ok';
      }).catch(function (err) {
        g.verifiedStudent = null;
        var info = classify(err);
        messageNode.textContent = info.retryable ? info.message : 'We could not match that Student ID to this school. Check the ID issued by your school.';
        messageNode.className = 'tmhw-hint tmhw-verify-error';
      }).finally(function () { button.disabled = false; button.textContent = 'Verify Student ID'; });
    }

    if (g.mode === 'signin') {
      var code = field('schoolCode', 'School code', { auto: 'organization', max: 24 });
      var sid = field('studentLoginId', 'Student ID', { auto: 'username', max: 64 });
      var pw = field('password', 'Password', { type: 'password', auto: 'current-password', max: 100 });
      var schoolNote = h('span', { class: 'tmhw-hint', text: '' });
      var studentNote = h('span', { class: 'tmhw-hint', text: '' });
      var schoolBtn = h('button', { class: 'tmhw-btn', type: 'button', onclick: function () { verifySchool(code.input, schoolBtn, schoolNote); } }, 'Verify school');
      var studentBtn = h('button', { class: 'tmhw-btn', type: 'button', onclick: function () { verifyStudent(code.input, sid.input, studentBtn, studentNote); } }, 'Verify Student ID');
      code.input.addEventListener('input', function () { g.verifiedSchool = null; g.verifiedStudent = null; schoolNote.textContent = ''; studentNote.textContent = ''; });
      sid.input.addEventListener('input', function () { g.verifiedStudent = null; studentNote.textContent = ''; });
      var btn = h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-block', type: 'submit' }, 'Sign in');
      var form = h('form', { novalidate: true, onsubmit: function (e) {
        e.preventDefault();
        if (g.busy) return;
        var v = { schoolCode: norm(code.input.value).toUpperCase(), studentLoginId: norm(sid.input.value), password: pw.input.value };
        if (!v.schoolCode || !v.studentLoginId || !v.password) return say('error', 'Enter your school code, student ID and password.');
        if (!g.verifiedSchool || g.verifiedSchool.code !== v.schoolCode) return say('error', 'Verify your school code before signing in.');
        if (!g.verifiedStudent || g.verifiedStudent.code !== v.schoolCode || g.verifiedStudent.id !== v.studentLoginId) return say('error', 'Verify your actual Student ID before signing in.');
        if (!c.online) return say('error', 'You are offline. Connect to the internet to sign in.');
        say('', ''); busy(btn, true, 'Sign in');
        c.call(function () { return c.svc.auth.signIn(v); }).then(function (identity) {
          pw.input.value = ''; if (g.form) g.form.password = '';
          if (!c.alive) return;
          var problem = checkIdentity(identity || c.svc.auth.currentIdentity());
          if (problem) { busy(btn, false, 'Sign in'); return say('error', problem); }
          c.teardownSession(); c.enter(identity || c.svc.auth.currentIdentity());
        }).catch(function (err) {
          if (err.stale || !c.alive) return;
          busy(btn, false, 'Sign in');
          var info = classify(err);
          say('error', info.code === 'forbidden' || info.code === 'auth' || info.code === 'not_found' ? 'The school code, student ID or password is not correct.' : info.message);
        });
      } }, verificationRow(code.box, schoolBtn), schoolNote, verificationRow(sid.box, studentBtn), studentNote, pw.box, btn,
        h('div', { class: 'tmhw-center' }, h('button', { class: 'tmhw-link', type: 'button', onclick: function () { c.showGate('activate'); } }, 'First time here? Create your account')),
        h('div', { class: 'tmhw-center' }, h('button', { class: 'tmhw-link', type: 'button', onclick: function () { c.showGate('forgot'); } }, 'Forgot your password?')));
      card.appendChild(h('h1', { class: 'tmhw-h1', text: 'Welcome back' }));
      card.appendChild(h('p', { class: 'tmhw-muted', text: 'Verify your school and enter the Student ID already issued by your school.' }));
      card.appendChild(notice); card.appendChild(form);
    } else if (g.mode === 'activate') {
      var acode = field('schoolCode', 'School code', { auto: 'organization', max: 24 });
      var aid = field('studentId', 'Official Student ID', { auto: 'username', max: 64 });
      var ap1 = field('newPassword', 'Create password', { type: 'password', auto: 'new-password', max: 100 });
      var ap2 = field('confirmPassword', 'Confirm password', { type: 'password', auto: 'new-password', max: 100 });
      var aschoolNote = h('span', { class: 'tmhw-hint', text: '' });
      var astudentNote = h('span', { class: 'tmhw-hint', text: '' });
      var aschoolBtn = h('button', { class: 'tmhw-btn', type: 'button', onclick: function () { verifySchool(acode.input, aschoolBtn, aschoolNote); } }, 'Verify school');
      var astudentBtn = h('button', { class: 'tmhw-btn', type: 'button', onclick: function () { verifyStudent(acode.input, aid.input, astudentBtn, astudentNote); } }, 'Verify Student ID');
      acode.input.addEventListener('input', function () { g.verifiedSchool = null; g.verifiedStudent = null; aschoolNote.textContent = ''; astudentNote.textContent = ''; });
      aid.input.addEventListener('input', function () { g.verifiedStudent = null; astudentNote.textContent = ''; });
      var activateBtn = h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-block', type: 'submit' }, 'Create account');
      var activateForm = h('form', { novalidate: true, onsubmit: function (e) {
        e.preventDefault();
        if (g.busy) return;
        var data = { schoolCode: norm(acode.input.value).toUpperCase(), studentId: norm(aid.input.value), password: ap1.input.value };
        if (!g.verifiedSchool || g.verifiedSchool.code !== data.schoolCode) return say('error', 'Verify your school code first.');
        if (!g.verifiedStudent || g.verifiedStudent.code !== data.schoolCode || g.verifiedStudent.id !== data.studentId) return say('error', 'Verify your actual Student ID first.');
        if (data.password.length < MIN_PASSWORD) return say('error', 'Your password needs at least ' + MIN_PASSWORD + ' characters.');
        if (data.password !== ap2.input.value) return say('error', 'The two passwords do not match.');
        if (!c.online) return say('error', 'You are offline. Connect to the internet and try again.');
        busy(activateBtn, true, 'Create account'); say('', '');
        c.call(function () { return c.svc.auth.registerAccount(data); }).then(function (identity) {
          if (!c.alive) return;
          var problem = checkIdentity(identity || c.svc.auth.currentIdentity());
          if (problem) { busy(activateBtn, false, 'Create account'); return say('error', problem); }
          c.teardownSession(); c.enter(identity || c.svc.auth.currentIdentity());
        }).catch(function (err) {
          if (err.stale || !c.alive) return;
          busy(activateBtn, false, 'Create account');
          var info = classify(err);
          say('error', info.code === 'rate_limited' ? info.message : (info.retryable ? info.message : (info.message || 'We could not create this account. Check your details.')));
        });
      } }, verificationRow(acode.box, aschoolBtn), aschoolNote, verificationRow(aid.box, astudentBtn), astudentNote, ap1.box, ap2.box, activateBtn,
        h('div', { class: 'tmhw-center' }, h('button', { class: 'tmhw-link', type: 'button', onclick: function () { c.showGate('signin'); } }, 'Back to sign in')));
      card.appendChild(h('h1', { class: 'tmhw-h1', text: 'Create your homework account' }));
      card.appendChild(h('p', { class: 'tmhw-muted', text: 'Verify your school and the Student ID already issued to you, then create your password.' }));
      card.appendChild(notice); card.appendChild(activateForm);
    } else if (g.mode === 'forgot') {
      card.appendChild(h('h1', { class: 'tmhw-h1', text: 'Forgot your password?' }));
      card.appendChild(h('p', { class: 'tmhw-muted', text: 'Password reset is not available yet. Please contact your school for assistance.' }));
      card.appendChild(notice);
      card.appendChild(h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-block', type: 'button', onclick: function () { c.showGate('activate'); } }, 'Back to account creation'));
      card.appendChild(h('div', { class: 'tmhw-center' }, h('button', { class: 'tmhw-link', type: 'button', onclick: function () { c.showGate('signin'); } }, 'Back to sign in')));
    } else {   // reset: choose a new password
      var p1 = field('newPassword', 'New password', { type: 'password', auto: 'new-password', max: 100, hint: 'At least ' + MIN_PASSWORD + ' characters.' });
      var p2 = field('confirmPassword', 'Type it again', { type: 'password', auto: 'new-password', max: 100 });
      var btn3 = h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-block', type: 'submit' }, 'Save new password');
      var form3 = h('form', { novalidate: true, onsubmit: function (e) {
        e.preventDefault();
        if (g.busy) return;
        if (p1.input.value.length < MIN_PASSWORD) return say('error', 'Your password needs at least ' + MIN_PASSWORD + ' characters.');
        if (p1.input.value !== p2.input.value) return say('error', 'The two passwords are not the same.');
        if (!c.online) return say('error', 'You are offline. Connect to the internet and try again.');
        say('', ''); busy(btn3, true, 'Save new password');
        c.call(function () { return c.svc.auth.completeReset({ ticket: g.ticket, newPassword: p1.input.value }); }).then(function () {
          if (!c.alive) return;
          c.showGate('signin'); c.gate.notice = { kind: 'success', text: 'Your password has been changed. Sign in with the new password.' }; c.render();
        }).catch(function (err) {
          if (err.stale || !c.alive) return;
          busy(btn3, false, 'Save new password');
          var info = classify(err);
          if (info.code === 'expired' || info.code === 'forbidden' || info.code === 'invalid') { c.showGate('forgot', 'That reset expired. Please start again.'); return; }
          say('error', info.message);
        });
      } }, p1.box, p2.box, btn3);
      card.appendChild(h('h1', { class: 'tmhw-h1', text: 'Choose a new password' }));
      card.appendChild(h('p', { class: 'tmhw-muted', text: 'Pick something only you know.' }));
      card.appendChild(notice); card.appendChild(form3);
    }
    return wrap;
  };

  function artSvg() {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 220 160'); s.setAttribute('width', '220'); s.setAttribute('height', '160'); s.setAttribute('focusable', 'false');
    s.innerHTML = '<rect x="40" y="96" width="140" height="10" rx="5" fill="#e3e8f4"/>' +
      '<rect x="62" y="40" width="96" height="60" rx="8" fill="#fff" stroke="#121a2b" stroke-width="3"/>' +
      '<rect x="72" y="52" width="46" height="6" rx="3" fill="#e8590c"/><rect x="72" y="66" width="70" height="6" rx="3" fill="#cfd6ea"/><rect x="72" y="80" width="56" height="6" rx="3" fill="#cfd6ea"/>' +
      '<circle cx="170" cy="48" r="12" fill="#ffe3d1"/><path d="M165 48l4 4 7-8" fill="none" stroke="#e8590c" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="48" cy="60" r="5" fill="#e8590c" opacity=".35"/><circle cx="190" cy="104" r="4" fill="#e8590c" opacity=".35"/>';
    return s;
  }

  /* ── list / dashboard ───────────────────────────────────────────── */

  P.paintList = function () {
    var c = this;
    if (c.view !== 'list' || !c.body) return;
    var s = c.state, body = c.body;
    clear(body);

    var counts = { todo: 0, progress: 0, submitted: 0, soon: 0 };
    s.assignments.forEach(function (a) {
      var st = c.statusOf(a).key;
      if (st === 'new' || st === 'progress' || st === 'pastdue') counts.todo++;
      if (st === 'progress') counts.progress++;
      if (st === 'submitted' || st === 'marked') counts.submitted++;
      var due = new Date(a.dueAt).getTime();
      if ((st === 'new' || st === 'progress') && isFinite(due) && due - c.now() < 7 * 864e5 && due > c.now()) counts.soon++;
    });

    body.appendChild(h('section', { class: 'tmhw-hero' },
      h('div', null,
        h('h1', { class: 'tmhw-h1', text: 'Hi ' + (norm((c.identity || {}).name).split(' ')[0] || 'there') + ', here is your homework' }),
        h('p', { class: 'tmhw-muted', text: 'Open an assignment to read it, answer it and hand it in.' })),
      h('div', { class: 'tmhw-hero-art', 'aria-hidden': 'true' }, artSvg())));

    body.appendChild(h('section', { class: 'tmhw-stats', 'aria-label': 'Summary' },
      stat('To do', counts.todo, 'accent'), stat('In progress', counts.progress), stat('Handed in', counts.submitted), stat('Due this week', counts.soon)));

    var tabs = h('div', { class: 'tmhw-tabs', role: 'tablist' });
    [['todo', 'To do'], ['done', 'Handed in'], ['all', 'All']].forEach(function (t) {
      tabs.appendChild(h('button', { class: 'tmhw-tab' + (s.tab === t[0] ? ' is-active' : ''), role: 'tab', 'aria-selected': String(s.tab === t[0]), type: 'button', onclick: function () { s.tab = t[0]; c.paintList(); } }, t[1]));
    });
    body.appendChild(tabs);

    if (s.error && !s.assignments.length) {
      body.appendChild(c.stateBox(s.error.message, 'Try again', function () { c.loadList(true).catch(function () {}); }));
      return;
    }
    if (!s.loaded && s.loading) { body.appendChild(skeleton()); return; }

    var items = s.assignments.filter(function (a) {
      var k = c.statusOf(a).key;
      if (s.tab === 'todo') return k === 'new' || k === 'progress' || k === 'pastdue';
      if (s.tab === 'done') return k === 'submitted' || k === 'marked';
      return true;
    }).sort(function (a, b) { return new Date(a.dueAt) - new Date(b.dueAt); });

    if (!items.length) {
      body.appendChild(c.stateBox(s.tab === 'todo' ? 'You are all caught up. No homework to do right now.' : s.tab === 'done' ? 'Nothing handed in yet.' : 'No homework has been set for your class yet.'));
    } else {
      var list = h('ul', { class: 'tmhw-cards' });
      items.forEach(function (a) { list.appendChild(c.cardNode(a)); });
      body.appendChild(list);
    }
    if (s.error) body.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: s.error.message }));
    if (s.next) {
      body.appendChild(h('div', { class: 'tmhw-center' },
        h('button', { class: 'tmhw-btn tmhw-btn-ghost', type: 'button', disabled: s.loading, onclick: function () { c.loadList(false).catch(function () {}); } }, s.loading ? 'Loading…' : 'Show more')));
    }
  };

  function stat(label, n, kind) { return h('div', { class: 'tmhw-stat' + (kind ? ' tmhw-stat-' + kind : '') }, h('strong', { text: String(n) }), h('span', { text: label })); }
  function skeleton() { return h('div', { class: 'tmhw-skeleton', 'aria-label': 'Loading homework', role: 'status' }, h('div'), h('div'), h('div')); }
  P.stateBox = function (message, actionLabel, action) {
    return h('div', { class: 'tmhw-empty', role: 'status' },
      h('div', { class: 'tmhw-empty-art', 'aria-hidden': 'true' }, artSvg()),
      h('p', { text: message }),
      actionLabel ? h('button', { class: 'tmhw-btn tmhw-btn-primary', type: 'button', onclick: action }, actionLabel) : null);
  };

  P.cardNode = function (a) {
    var c = this, st = c.statusOf(a);
    return h('li', { class: 'tmhw-assign' },
      st.key === 'marked' ? h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-sm tmhw-assign-results', type: 'button', onclick: function () { c.openResult(a.id); } }, 'View results') : null,
      h('button', { class: 'tmhw-assign-btn', type: 'button', onclick: function () { c.openAssignment(a.id); } },
        h('span', { class: 'tmhw-assign-top' },
          h('span', { class: 'tmhw-chip tmhw-chip-' + st.key, text: st.label }),
          h('span', { class: 'tmhw-subject', text: a.subject || '' })),
        h('strong', { class: 'tmhw-assign-title', text: a.title || 'Homework' }),
        h('span', { class: 'tmhw-assign-meta' },
          h('span', { text: 'Due ' + fmtDate(a.dueAt) }),
          h('span', { text: (a.questionCount || (a.questions || []).length || 0) + ' questions' }),
          a.totalMarks ? h('span', { text: a.totalMarks + ' marks' }) : null)));
  };

  /* ═══ 6. Assignment viewer + answers ═════════════════════════════════ */

  P.openAssignment = function (id) {
    var c = this;
    c.view = 'viewer';
    c.attempt = null;
    c.render();
    c.body.appendChild(skeleton());
    return c.once('open:' + id, function () {
      return Promise.all([
        c.call(function () { return c.svc.data.getAssignment(id); }),
        c.store.get('draft:' + id).catch(function () { return null; }),
        c.store.get('submission:' + id).catch(function () { return null; }),
        c.call(function () { return c.svc.submissions.loadDraft(id); }).catch(function (e) { if (e.stale) throw e; return undefined; })
      ]);
    }).then(function (r) {
      var assignment = r[0], local = r[1], pending = r[2], remote = r[3];
      c.releaseUrls();
      var a = c.attempt = {
        assignment: assignment, id: id, answers: {}, uploadedPhotoIds: local && Array.isArray(local.uploadedPhotoIds) ? local.uploadedPhotoIds.slice() : [], baseRevision: 0, dirty: false, version: 0, syncedVersion: 0,
        syncing: false, retries: 0, save: 'idle', conflict: null, saveMsg: '', sub: pending || null, locked: false, remoteKnown: remote !== undefined
      };
      var sub = c.state.subs[id];
      if (sub && sub.submissionId && sub.status !== 'draft') a.locked = { receipt: sub };
      a.removedPhotoIds = local && Array.isArray(local.removedPhotoIds) ? local.removedPhotoIds.slice() : [];
      a.photoStatus = {};
      if (remote && remote.answers) a.uploadedPhotoIds = union(a.uploadedPhotoIds, allPhotoIds(remote.answers));
      // Pick the starting answers: unsynced device edits win, otherwise the server copy, otherwise the device copy.
      if (local && local.dirty) {
        a.answers = cleanAnswers(assignment, local.answers); a.baseRevision = local.baseRevision || 0; a.dirty = true; a.version = 1;
        var mine = withoutPhotos(a.answers, a.uploadedPhotoIds);
        if (remote && remote.revision > a.baseRevision && !same(withoutPhotos(cleanAnswers(assignment, remote.answers), a.uploadedPhotoIds), mine)) a.conflict = remote;
        else if (remote && remote.revision > a.baseRevision) a.baseRevision = remote.revision;
      } else if (remote && remote.answers) {
        a.answers = cleanAnswers(assignment, remote.answers); a.baseRevision = remote.revision || 0;
      } else if (local && local.answers) {
        a.answers = cleanAnswers(assignment, local.answers); a.baseRevision = local.baseRevision || 0;
      }
      c.view = 'viewer';
      c.render();
      if (a.dirty) { c.setSave('saved-local'); c.syncSoon(500); }
      if (a.sub && (a.sub.state === 'pending' || a.sub.state === 'unknown' || a.sub.state === 'sending')) c.resolveSubmission(a);
    }).catch(function (err) {
      if (err.stale) return;
      c.log('open', err);
      var info = classify(err);
      c.view = 'list'; c.render();
      c.body.insertBefore(h('p', { class: 'tmhw-notice tmhw-notice-error', role: 'alert', text: info.code === 'not_found' || info.code === 'forbidden' ? 'This homework is not available to you.' : info.message }), c.body.firstChild);
    });
  };

  P.closeAssignment = function () {
    var c = this;
    c.flushNow();
    c.cancel('sync'); c.cancel('local');
    c.attempt = null; c.releaseUrls();
    c.view = 'list'; c.render();
    c.loadLocalDraftFlags().then(function () { c.paintList(); }).catch(function () {});
  };

  P.paintViewer = function () {
    var c = this, a = c.attempt, body = c.body;
    clear(body);
    if (!a) return;
    var as = a.assignment, st = c.statusOf(as);
    var closed = as.status === 'closed' && !a.locked;
    var locked = !!a.locked;

    body.appendChild(h('div', { class: 'tmhw-viewbar' },
      h('button', { class: 'tmhw-back', type: 'button', onclick: function () { c.closeAssignment(); } }, '← All homework'),
      h('span', { class: 'tmhw-save', id: 'tmhw-save', role: 'status', 'aria-live': 'polite' })));
    body.appendChild(h('section', { class: 'tmhw-card tmhw-intro' },
      h('div', { class: 'tmhw-assign-top' }, h('span', { class: 'tmhw-chip tmhw-chip-' + st.key, text: st.label }), h('span', { class: 'tmhw-subject', text: as.subject || '' })),
      h('h1', { class: 'tmhw-h1', text: as.title || 'Homework' }),
      h('p', { class: 'tmhw-meta' },
        h('span', { text: 'Due ' + fmtDate(as.dueAt) }),
        as.estimatedMinutes ? h('span', { text: '≈ ' + as.estimatedMinutes + ' min' }) : null,
        as.totalMarks ? h('span', { text: as.totalMarks + ' marks' }) : null),
      as.allowLate && as.lateNote ? h('p', { class: 'tmhw-note', text: instructionText(as.lateNote) }) : null,
      as.instructions ? h('p', { class: 'tmhw-text', text: instructionText(as.instructions) }) : null,
      as.assessmentInstructions ? h('p', { class: 'tmhw-text tmhw-muted', text: instructionText(as.assessmentInstructions) }) : null,
      as.paperInstructions ? h('section', { class: 'tmhw-paper-instructions' }, h('strong', { text: 'Past paper instructions' }), h('p', { class: 'tmhw-text', text: instructionText(as.paperInstructions) })) : null,
      paperNode(c, as),
      attachmentsNode(c, as)));

    if (closed) body.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: 'This homework is closed. You can read it but you can no longer hand it in.' }));
    if (a.conflict) body.appendChild(c.conflictNode());
    if (locked) body.appendChild(c.receiptNode(a.locked.receipt));

    var form = h('form', { class: 'tmhw-questions', novalidate: true, onsubmit: function (e) { e.preventDefault(); c.askSubmit(); } });
    (as.questions || []).forEach(function (q, i) { form.appendChild(c.questionNode(q, i, locked || closed)); });
    body.appendChild(form);

    var sub = a.sub;
    if (sub && sub.state !== 'confirmed') body.appendChild(c.pendingNode(sub));

    if (!locked) {
      body.appendChild(h('div', { class: 'tmhw-submitbar' },
        h('span', { class: 'tmhw-progress', id: 'tmhw-progress' }),
        h('button', { class: 'tmhw-btn tmhw-btn-primary', id: 'tmhw-submit', type: 'button', disabled: closed || !!a.submitting || !!(sub && sub.state !== 'failed'), onclick: function () { c.askSubmit(); } }, a.submitting ? 'Sending your work…' : 'Hand in homework')));
      c.paintProgress();
    }
    c.paintSave();
    if (global.TMNotation && typeof global.TMNotation.enhanceAll === 'function') global.TMNotation.enhanceAll(c.root);
  };

  P.paintProgress = function () {
    var a = this.attempt; if (!a) return;
    var el = global.document.getElementById('tmhw-progress'); if (!el) return;
    var qs = a.assignment.questions || [], done = 0;
    qs.forEach(function (q, i) { if (isAnswered(q, a.answers[i])) done++; });
    el.textContent = done + ' of ' + qs.length + ' answered';
  };

  function paperNode(c, as) {
    var paper = as.paper;
    if (!paper || !paper.attachmentId) return null;
    var wrap = h('section', { class: 'tmhw-paper-card' },
      h('div', { class: 'tmhw-paper-card-copy' },
        h('span', { class: 'tmhw-paper-eyebrow', text: 'ASSIGNED PAST PAPER' }),
        h('strong', { class: 'tmhw-paper-title', text: paper.title || 'Past paper' }),
        h('span', { class: 'tmhw-muted', text: 'Open the original paper, then return here to continue your answers.' })),
      h('button', { class: 'tmhw-btn tmhw-btn-primary', type: 'button', onclick: function () { openPaperPreview(c, as, paper); } }, 'Open past paper'));
    return wrap;
  }

  function openPaperPreview(c, as, paper) {
    var overlay = h('div', { class: 'tmhw-paper-back', role: 'dialog', 'aria-modal': 'true', 'aria-label': paper.title || 'Past paper' });
    var panel = h('div', { class: 'tmhw-paper-preview' });
    var close = function () { overlay.remove(); };
    panel.appendChild(h('header', { class: 'tmhw-paper-preview-head' },
      h('div', null, h('strong', { text: paper.title || 'Past paper' }), h('span', { text: 'Your answers remain saved while you view this paper.' })),
      h('button', { class: 'tmhw-btn tmhw-btn-ghost tmhw-btn-sm', type: 'button', onclick: close }, 'Close paper')));
    var stage = h('div', { class: 'tmhw-paper-stage' }, h('p', { class: 'tmhw-muted', text: 'Loading past paper…' }));
    panel.appendChild(stage); overlay.appendChild(panel);
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    c.root.appendChild(overlay);
    c.call(function () { return c.svc.data.getResource(as.id, paper.attachmentId); }).then(function (blob) {
      if (!overlay.isConnected) return;
      clear(stage);
      var url = c.urlFor(blob);
      if ((blob.type || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(paper.title || '')) {
        stage.appendChild(h('iframe', { class: 'tmhw-paper-frame', src: url, title: paper.title || 'Past paper PDF' }));
      } else if (/^image\//i.test(blob.type || '')) {
        stage.appendChild(h('img', { class: 'tmhw-paper-image', src: url, alt: paper.title || 'Past paper' }));
      } else {
        stage.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-warn', text: 'This paper format cannot be previewed in the browser. Ask your teacher to upload a PDF or image.' }));
      }
    }).catch(function (err) {
      if (!overlay.isConnected || err.stale) return;
      clear(stage);
      stage.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: classify(err).message }));
      stage.appendChild(h('button', { class: 'tmhw-btn tmhw-btn-ghost', type: 'button', onclick: close }, 'Close'));
    });
    var closeButton = panel.querySelector('button'); if (closeButton) closeButton.focus();
  }

  function attachmentsNode(c, as) {
    var list = as.attachments || [];
    if (!list.length) return null;
    return h('div', { class: 'tmhw-files' }, h('strong', { text: 'Files' }),
      list.map(function (f) {
        var btn = h('button', { class: 'tmhw-link', type: 'button' }, f.name + (f.size ? ' (' + fmtSize(f.size) + ')' : ''));
        btn.addEventListener('click', function () {
          btn.disabled = true;
          c.call(function () { return c.svc.data.getResource(as.id, f.resource); }).then(function (blob) {
            var u = c.urlFor(blob), a = h('a', { href: u, download: f.name || 'file' });
            global.document.body.appendChild(a); a.click(); a.remove();
          }).catch(function (e) { if (!e.stale) btn.textContent = f.name + ' · ' + classify(e).message; }).then(function () { btn.disabled = false; });
        });
        return h('div', null, btn);
      }));
  }

  P.conflictNode = function () {
    var c = this, a = c.attempt, remote = a.conflict;
    return h('div', { class: 'tmhw-notice tmhw-notice-warn', role: 'alert' },
      h('p', { text: 'Newer answers were saved from another device or tab.' }),
      h('div', { class: 'tmhw-row' },
        h('button', { class: 'tmhw-btn tmhw-btn-sm tmhw-btn-ghost', type: 'button', onclick: function () {
          a.answers = cleanAnswers(a.assignment, remote.answers); a.baseRevision = remote.revision || 0; a.conflict = null; a.dirty = false;
          a.uploadedPhotoIds = union(a.uploadedPhotoIds, allPhotoIds(a.answers));
          c.persistLocal(); c.paintViewer(); c.setSave('saved-server');
        } }, 'Use the saved answers'),
        h('button', { class: 'tmhw-btn tmhw-btn-sm tmhw-btn-primary', type: 'button', onclick: function () {
          a.baseRevision = remote.revision || a.baseRevision; a.conflict = null; a.dirty = true; a.version++;
          c.persistLocal(); c.paintViewer(); c.syncSoon(100);
        } }, 'Keep what is on this device')));
  };


  /* ═══ Results and notifications (released marks only; the server enforces this) ═══ */

  P.pollNotifications = function () {
    var c = this, n = c.svc.notifications;
    if (!n || !c.alive || !c.identity) return;
    var gen = c.generation;
    var next = function () { c.later('notif', 60000, function () { c.pollNotifications(); }); };
    if (global.document.hidden || !c.online) { next(); return; }
    n.unreadCount().then(function (count) {
      if (gen !== c.generation) return;
      c.state.unread = Number(count) || 0; c.paintBell();
    }).catch(function () {}).then(function () { if (gen === c.generation) next(); });
  };

  P.paintBell = function () {
    var c = this, el = c.bellBadge;
    if (!el) return;
    var n = c.state.unread || 0;
    el.textContent = n > 99 ? '99+' : String(n); el.hidden = !n;
    if (c.bellBtn) c.bellBtn.setAttribute('aria-label', n ? n + ' unread notifications' : 'Notifications');
  };

  P.bellNode = function () {
    var c = this;
    if (!c.svc.notifications) return null;
    c.bellBadge = h('span', { class: 'tmhw-bell-badge', hidden: true });
    var svg = global.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '20'); svg.setAttribute('height', '20');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    var path = global.document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0');
    svg.appendChild(path);
    c.bellBtn = h('button', { class: 'tmhw-bell-btn', type: 'button', 'aria-label': 'Notifications', 'aria-haspopup': 'dialog', onclick: function () { c.openNotifications(); } }, svg, c.bellBadge);
    c.paintBell();
    return c.bellBtn;
  };

  P.openNotifications = function () {
    var c = this, n = c.svc.notifications;
    var overlay = h('div', { class: 'tmhw-modal-back' });
    var close = function () { overlay.remove(); if (c.bellBtn) c.bellBtn.focus(); };
    var list = h('ul', { class: 'tmhw-nlist' });
    var status = h('p', { class: 'tmhw-muted', text: 'Loading…' });
    var all = h('button', { class: 'tmhw-btn tmhw-btn-ghost tmhw-btn-sm', type: 'button', onclick: function () {
      n.markAllRead().then(function () { c.state.unread = 0; c.paintBell(); Array.prototype.forEach.call(list.querySelectorAll('.is-unread'), function (b) { b.classList.remove('is-unread'); }); }).catch(function () {});
    } }, 'Mark all read');
    overlay.appendChild(h('div', { class: 'tmhw-modal tmhw-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tmhw-nt' },
      h('div', { class: 'tmhw-row', style: 'justify-content:space-between' }, h('h2', { id: 'tmhw-nt', class: 'tmhw-h2', text: 'Notifications' }), all),
      status, list,
      h('div', { class: 'tmhw-row tmhw-end' }, h('button', { class: 'tmhw-btn tmhw-btn-ghost', type: 'button', onclick: close }, 'Close'))));
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    c.root.appendChild(overlay);
    var gen = c.generation;
    n.list().then(function (r) {
      if (gen !== c.generation) return;
      var items = r.notifications || [];
      c.state.unread = Number(r.unreadCount) || 0; c.paintBell();
      status.textContent = items.length ? '' : 'You are all caught up.';
      items.forEach(function (item) {
        list.appendChild(h('li', null, h('button', { type: 'button', class: 'tmhw-nitem' + (item.isRead ? '' : ' is-unread'), onclick: function () {
          if (!item.isRead) { item.isRead = true; c.state.unread = Math.max(0, (c.state.unread || 0) - 1); c.paintBell(); n.markRead(item.id).catch(function () {}); }
          close();
          if (item.assignmentId && /result|correct/.test(String(item.type || ''))) c.openResult(item.assignmentId);
        } }, h('strong', { text: item.title || 'Homework' }), h('span', { text: item.message || '' }), h('em', { text: fmtDate(item.createdAt) }))));
      });
    }).catch(function (e) { if (gen === c.generation) status.textContent = classify(e).message; });
    var first = overlay.querySelector('button'); if (first) first.focus();
  };

  P.openResult = function (assignmentId) {
    var c = this;
    var overlay = h('div', { class: 'tmhw-modal-back tmhw-results-back' });
    var close = function () { overlay.remove(); };
    var box = h('div', { class: 'tmhw-results', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Your results' }, h('p', { class: 'tmhw-muted', text: 'Loading your results…' }));
    overlay.appendChild(box);
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    c.root.appendChild(overlay);
    c.call(function () { return c.svc.submissions.getResult(assignmentId); }).then(function (r) {
      clear(box); box.appendChild(c.resultNode(r, close));
      var b = box.querySelector('button'); if (b) b.focus();
    }).catch(function (e) {
      if (e.stale) return;
      clear(box);
      box.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: e.code === 'not_found' ? 'Your teacher has not released results for this homework yet.' : classify(e).message }));
      box.appendChild(h('div', { class: 'tmhw-row tmhw-end' }, h('button', { class: 'tmhw-btn tmhw-btn-ghost', type: 'button', onclick: close }, 'Close')));
    });
  };

  P.resultNode = function (r, close) {
    var c = this;
    var pct = r.percentage != null ? Math.round(Number(r.percentage) * 10) / 10 : (r.totalPossible ? Math.round(r.totalAwarded / r.totalPossible * 1000) / 10 : null);
    var tone = pct == null ? 'mid' : pct >= 70 ? 'high' : pct >= 50 ? 'mid' : 'low';
    var wrap = h('div', { class: 'tmhw-res' });
    wrap.appendChild(h('div', { class: 'tmhw-res-top' },
      h('div', null, h('p', { class: 'tmhw-eyebrow', text: [r.subject, r.teacherName && 'Marked by ' + r.teacherName].filter(Boolean).join(' · ') || 'Your result' }),
        h('h2', { class: 'tmhw-h2', text: r.assignmentTitle || 'Homework result' })),
      h('button', { class: 'tmhw-btn tmhw-btn-ghost tmhw-btn-sm', type: 'button', onclick: close }, 'Close')));
    wrap.appendChild(h('div', { class: 'tmhw-score tmhw-score-' + tone },
      h('strong', { text: (r.totalAwarded == null ? '–' : r.totalAwarded) + (r.totalPossible ? ' / ' + r.totalPossible : '') }),
      h('span', { text: pct == null ? 'marks' : pct + '%' })));
    if (r.correction) wrap.appendChild(h('div', { class: 'tmhw-notice tmhw-notice-warn', role: 'status' },
      h('strong', { text: 'Corrected result (version ' + r.version + '). ' }), h('span', { text: r.correction.reason || 'Your teacher updated your marks.' })));
    if (r.releasedAt) wrap.appendChild(h('p', { class: 'tmhw-muted', text: 'Released ' + fmtDate(r.releasedAt) + (r.late ? ' · handed in late' : '') }));
    if (r.overallFeedback) wrap.appendChild(h('section', { class: 'tmhw-res-fb' }, h('strong', { text: 'Teacher feedback' }), h('p', { class: 'tmhw-text', text: r.overallFeedback })));
    if (r.legacy) wrap.appendChild(h('p', { class: 'tmhw-muted', text: 'Question-by-question marks are not available for this older result.' }));
    (r.questions || []).forEach(function (q, i) {
      var full = q.maxMarks > 0 && q.awarded >= q.maxMarks;
      wrap.appendChild(h('article', { class: 'tmhw-rq' },
        h('div', { class: 'tmhw-rq-head' }, h('span', { class: 'tmhw-q-num', text: String((q.index != null ? q.index : i) + 1) }),
          h('span', { class: 'tmhw-rq-marks' + (full ? ' is-full' : ''), text: (q.awarded == null ? '–' : q.awarded) + ' / ' + q.maxMarks })),
        q.prompt ? h('p', { class: 'tmhw-rq-prompt tmhw-text', text: q.prompt, dataset: { notationPrompt: 'true' } }) : null,
        h('div', { class: 'tmhw-rq-label', text: 'Your answer' }),
        h('div', { class: 'tmhw-rq-answer tmhw-text', text: q.answerText || 'No answer given' }),
        q.feedback ? h('div', { class: 'tmhw-rq-fb' }, h('strong', { text: 'Feedback: ' }), h('span', { class: 'tmhw-text', text: q.feedback })) : null,
        (q.parts || []).length ? h('div', { class: 'tmhw-result-parts' },
          h('strong', { text: 'Marks for each question' }),
          (q.parts || []).map(function (part, pi) {
            var awarded = part.awarded == null ? '–' : part.awarded;
            return h('div', { class: 'tmhw-result-part', key: 'part-' + pi },
              h('span', { text: part.label || ('Part ' + String.fromCharCode(97 + pi)) }),
              h('strong', { text: awarded + ' / ' + part.maxMarks + ' marks' }));
          })) : null,
        q.modelAnswer ? h('div', { class: 'tmhw-rq-model' }, h('strong', { text: 'Model answer: ' }), h('span', { class: 'tmhw-text', text: q.modelAnswer })) : null));
      var resultPrompt = wrap.lastChild && wrap.lastChild.querySelector('[data-notation-prompt]');
      if (resultPrompt && global.TMNotation) global.TMNotation.renderInto(resultPrompt, q.prompt || '');
      var card = wrap.lastChild;
      if ((q.boxes || []).length) card.appendChild(c.boxMarksNode(q.boxes));
      if ((q.photos || []).length && c.svc.submissions.getAnswerPhotos) card.insertBefore(c.resultPhotosNode(r.assignmentId, q.photos), card.querySelector('.tmhw-rq-answer').nextSibling);
    });
    return wrap;
  };

  // The boxes the teacher named and marked, in the teacher's order.
  P.boxMarksNode = function (boxes) {
    return h('div', { class: 'tmhw-result-parts' }, h('strong', { text: 'Marking' }), boxes.map(function (b) {
      return h('div', { class: 'tmhw-result-box' },
        h('div', { class: 'tmhw-result-part' }, h('span', { class: 'tmhw-text', text: b.name }), h('strong', { text: (b.awarded == null ? '–' : b.awarded) + ' / ' + b.maxMarks + ' marks' })),
        b.comment ? h('p', { class: 'tmhw-muted tmhw-text', text: b.comment }) : null);
    }));
  };
  P.resultPhotosNode = function (assignmentId, photoIds) {
    var c = this, box = h('div', { class: 'tmhw-res-photos' }, h('p', { class: 'tmhw-muted', text: 'Loading your photos…' }));
    c.svc.submissions.getAnswerPhotos(assignmentId, photoIds).then(function (found) {
      clear(box);
      photoIds.forEach(function (id, n) {
        var item = found[id];
        if (!item) { box.appendChild(h('p', { class: 'tmhw-muted', text: 'Photo ' + (n + 1) + ' is not on this device. Open your results again when you are online.' })); return; }
        var url = typeof item === 'string' ? item : global.URL.createObjectURL(item);
        box.appendChild(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, h('img', { src: url, alt: 'Your handwritten work, photo ' + (n + 1) })));
      });
    }).catch(function () { clear(box); box.appendChild(h('p', { class: 'tmhw-muted', text: 'Your photos could not be loaded.' })); });
    return box;
  };

  P.receiptNode = function (r) {
    var c = this;
    return h('div', { class: 'tmhw-receipt', role: 'status' },
      h('strong', { text: 'Handed in' }),
      h('span', { text: r.receivedAt ? 'Received ' + fmtDate(r.receivedAt) + (r.late ? ' (late)' : '') : '' }),
      r.submissionId ? h('span', { class: 'tmhw-muted', text: 'Receipt: ' + String(r.submissionId).slice(-8).toUpperCase() }) : null,
      r.feedbackReleased ? h('button', { class: 'tmhw-btn tmhw-btn-primary tmhw-btn-sm', type: 'button', onclick: function () { c.openResult(r.assignmentId || (c.attempt && c.attempt.id)); } }, 'View results') : null);
  };

  P.pendingNode = function (sub) {
    var c = this, a = c.attempt;
    var text = {
      pending: 'Your homework is ready to send but has not reached the school yet. It is saved on this device and will be sent when you are online.',
      sending: 'Sending your homework…',
      unknown: 'We could not confirm that your homework arrived. Your answers are safe on this device. Please do not start again. We are checking.',
      failed: sub.message || 'Your homework could not be handed in.'
    }[sub.state] || '';
    return h('div', { class: 'tmhw-notice ' + (sub.state === 'failed' ? 'tmhw-notice-error' : 'tmhw-notice-warn'), role: 'status', 'aria-live': 'polite' },
      h('p', { text: text }),
      (sub.state === 'unknown' || sub.state === 'pending') && c.online
        ? h('button', { class: 'tmhw-btn tmhw-btn-sm tmhw-btn-ghost', type: 'button', onclick: function () { c.resolveSubmission(a, true); } }, 'Check now') : null);
  };

  /* ── question renderers (replaceable via register('question:<type>')) ── */

  P.questionNode = function (q, i, readOnly) {
    var c = this, a = c.attempt;
    var custom = registry['question:' + q.type];
    var fs = h('fieldset', { class: 'tmhw-q', id: 'tmhw-q' + i, disabled: readOnly },
      h('legend', { class: 'tmhw-q-head' },
        h('span', { class: 'tmhw-q-num', text: String(i + 1) }),
        h('span', { class: 'tmhw-q-type', text: TYPE_LABEL[q.type] || 'Question' }),
        q.marks ? h('span', { class: 'tmhw-q-marks', text: q.marks + (q.marks === 1 ? ' mark' : ' marks') }) : null,
        q.required ? h('span', { class: 'tmhw-req', text: 'Required' }) : null),
      h('p', { class: 'tmhw-q-prompt', text: q.prompt || '', dataset: { notationPrompt: 'true' } }),
      q.instructions ? h('p', { class: 'tmhw-muted', text: q.instructions, dataset: { notationInstructions: 'true' } }) : null,
      mediaNode(c, q));
    if (q.type === 'paper_question' && (q.parts || []).length) {
      fs.appendChild(h('div', { class: 'tmhw-paper-parts' },
        h('strong', { text: 'Questions to answer' }),
        h('p', { class: 'tmhw-muted', text: q.parts.every(function (x) { return x.choice; }) ? 'Tap one letter for each item.' : 'Write the question number beside each answer on your page.' }),
        paperPartsList(q.parts, q.rule)));
    }
    if (global.TMNotation) {
      var promptNode = fs.querySelector('[data-notation-prompt]'); if (promptNode) global.TMNotation.renderInto(promptNode, q.prompt || '');
      var instructionsNode = fs.querySelector('[data-notation-instructions]'); if (instructionsNode) global.TMNotation.renderInto(instructionsNode, q.instructions || '');
    }
    var set = function (v) { c.setAnswer(i, v); };
    var get = function () { return a.answers[i]; };
    try {
      if (custom) fs.appendChild(custom({ question: q, index: i, value: get(), set: set, readOnly: readOnly, assignment: a.assignment, services: c.svc }));
      else if (BUILTIN[q.type]) fs.appendChild(BUILTIN[q.type](q, i, get, set, c));
      else fs.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-warn', text: 'This question type (' + q.type + ') is not supported in this version of the app. Ask your teacher, and do not worry: your other answers are saved.' }));
    } catch (e) {
      c.log('render-question', e);
      fs.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: 'This question could not be shown.' }));
    }
    /* Student answer fields are plain text; no notation editor is attached to them. */
    fs.appendChild(h('p', { class: 'tmhw-error', id: 'tmhw-err' + i, role: 'alert', hidden: true }));
    return fs;
  };

  // Question images load only when they are near the screen.
  function mediaNode(c, q) {
    var items = q.media || [];
    if (!items.length) return null;
    var wrap = h('div', { class: 'tmhw-media' });
    items.forEach(function (m) {
      var slot = h('div', { class: 'tmhw-media-slot', text: 'Loading picture…' });
      wrap.appendChild(slot);
      var started = false;
      function load() {
        if (started) return; started = true;
        var assignmentId = c.attempt.id;
        var meta = c.attempt.assignment.resources && c.attempt.assignment.resources[m.resource];
        var resourcePromise;
        if (meta && meta.kind === 'diagram-package') {
          resourcePromise = c.call(function () { return c.svc.data.getDiagram(assignmentId, m.resource); }).then(function (result) {
            var renderer = global.TeachMateDiagramEditor;
            if (!renderer || typeof renderer.renderFlattened !== 'function') {
              var missing = new Error('The diagram renderer is not available. Refresh the app and try again.');
              missing.code = 'not_ready'; throw missing;
            }
            // Use the same renderer as the teacher editor: crops, rotation,
            // covers and learner-visible annotations are baked into the image.
            return renderer.renderFlattened(result.imageBlob, result.diagram, 1600);
          });
        } else {
          resourcePromise = c.call(function () { return c.svc.data.getResource(assignmentId, m.resource); });
        }
        resourcePromise.then(function (blob) {
          clear(slot); slot.classList.add('is-loaded');
          slot.appendChild(h('img', { src: c.urlFor(blob), alt: m.name || 'Question picture', loading: 'lazy', decoding: 'async' }));
        }).catch(function (e) {
          if (e.stale) return;
          started = false; slot.textContent = 'This picture could not be loaded. ';
          slot.appendChild(h('button', { class: 'tmhw-link', type: 'button', onclick: load }, 'Try again'));
        });
      }
      if ('IntersectionObserver' in global) {
        var io = new IntersectionObserver(function (es) { if (es.some(function (e) { return e.isIntersecting; })) { io.disconnect(); load(); } }, { rootMargin: '300px' });
        io.observe(slot); c.cleanups.push(function () { io.disconnect(); });
      } else load();
    });
    return wrap;
  }

  function choice(type, name, label, checked, onchange) {
    var input = h('input', { type: type, name: name, checked: checked });
    input.addEventListener('change', function () { onchange(input.checked); });
    return h('label', { class: 'tmhw-choice' }, input, h('span', { text: label }));
  }
  function answerText(value) { return value && typeof value === 'object' && !Array.isArray(value) ? String(value.text || '') : (typeof value === 'string' ? value : ''); }
  // Shows the paper's questions the way the paper prints them: question, then (a), then (i), with each question's marks.
  function paperPartsList(parts, rule) {
    var optional = rule && Array.isArray(rule.optional) ? rule.optional.map(function (x) { return String(x).toUpperCase(); }) : [];
    var order = [], map = {};
    (parts || []).forEach(function (p, index) {
      var m = /^\s*([A-Za-z]{0,2}\s?\d+)\s*(.*)$/.exec(String(p.label || ''));
      var key = m ? m[1].replace(/\s+/g, '').toUpperCase() : '#' + index;
      if (!map[key]) { map[key] = { key: key, items: [], marks: 0, labelled: !!m, section: (/^([A-Z]{1,2})\d/.exec(key) || [])[1] || '', optional: optional.indexOf(key) >= 0 }; order.push(map[key]); }
      map[key].items.push({ part: p, depth: m && m[2] ? Math.min(2, (m[2].match(/\(/g) || []).length) : 0 });
      map[key].marks = Math.round((map[key].marks + (Number(p.marks) || 0)) * 100) / 100;
    });
    var list = h('div', { class: 'tmhw-paper-list' });
    function marksText(n) { return n + (n === 1 ? ' mark' : ' marks'); }
    if (optional.length) list.appendChild(h('p', { class: 'tmhw-rule-note', text: 'Answer the compulsory questions and any ' + rule.pick + ' of the ' + order.filter(function (g) { return g.optional; }).length + ' questions marked Optional.' }));
    var lastSection = null, total = 0;
    var compulsory = 0, optMarks = [];
    order.forEach(function (g) {
      if (g.optional) optMarks.push(g.marks); else compulsory += g.marks;
      if (g.section && g.section !== lastSection) list.appendChild(h('h4', { class: 'tmhw-section-head', text: 'Section ' + g.section }));
      lastSection = g.section || lastSection;
      if (g.labelled && (g.items.length > 1 || g.items[0].depth > 0 || g.optional)) {
        list.appendChild(h('div', { class: 'tmhw-paper-group-head' }, h('strong', { text: 'Question ' + g.key + (g.optional ? ' (optional)' : '') }), h('span', { text: marksText(g.marks) })));
      }
      g.items.forEach(function (it) {
        list.appendChild(h('div', { class: 'tmhw-paper-row tmhw-depth-' + it.depth }, h('span', { text: it.part.label }), h('span', { text: marksText(Number(it.part.marks) || 0) })));
      });
    });
    optMarks.sort(function (a, b) { return b - a; });
    total = compulsory + optMarks.slice(0, optional.length ? Math.min(rule.pick, optMarks.length) : 0).reduce(function (t, x) { return t + x; }, 0);
    list.appendChild(h('div', { class: 'tmhw-paper-total' }, h('strong', { text: optional.length ? 'Marks that count' : 'Total' }), h('strong', { text: marksText(Math.round(total * 100) / 100) })));
    return list;
  }

  // Tap-the-letter answers for multiple-choice items of a past paper.
  function choiceGrid(q, get, set, c, choiceParts) {
    var letters = 'ABCDE'.slice(0, q.choiceCount === 5 ? 5 : 4).split('');
    var box = h('div', { class: 'tmhw-choice-grid', role: 'group', 'aria-label': 'Multiple-choice answers' },
      h('strong', { text: 'Tap your answers' }),
      h('p', { class: 'tmhw-muted', text: 'Tap a letter for each item. Tap it again to clear it.' }));
    choiceParts.forEach(function (cp) {
      var row = h('div', { class: 'tmhw-choice-row' }, h('span', { class: 'tmhw-choice-label', text: String(cp.part.label) }));
      var buttons = {};
      function paint() {
        var cur = (answerChoices(get()) || {})[String(cp.index)] || '';
        letters.forEach(function (L) { buttons[L].className = 'tmhw-choice-btn' + (cur === L ? ' is-on' : ''); buttons[L].setAttribute('aria-pressed', cur === L ? 'true' : 'false'); });
      }
      letters.forEach(function (L) {
        buttons[L] = h('button', { type: 'button', class: 'tmhw-choice-btn', 'aria-label': 'Item ' + cp.part.label + ', option ' + L, text: L, onclick: function () {
          if (c.attempt && c.attempt.submitting) return;
          var prev = get(), ch = Object.assign({}, answerChoices(prev) || {});
          if (ch[String(cp.index)] === L) delete ch[String(cp.index)]; else ch[String(cp.index)] = L;
          set(composeAnswer(prev, answerText(prev), answerPhotoIds(prev), ch));
          paint();
        } });
        row.appendChild(buttons[L]);
      });
      box.appendChild(row); paint();
    });
    return box;
  }

  function photoLimit(type) { return type === 'paper_question' ? 16 : 4; }   // a whole paper needs more pages
  function answerChoices(value) { return value && typeof value === 'object' && !Array.isArray(value) && value.choices && typeof value.choices === 'object' ? value.choices : null; }
  // Builds an answer from its typed text, its photos and the letters tapped, keeping whichever exist.
  function composeAnswer(prev, text, photos, choices) {
    var ch = choices === undefined ? answerChoices(prev) : choices;
    if (ch && Object.keys(ch).length) return { text: text, photos: photos, choices: ch };
    return photos.length ? { text: text, photos: photos } : text;
  }
  function answerPhotoIds(value) { return value && typeof value === 'object' && Array.isArray(value.photos) ? value.photos.slice() : []; }
  function answerPhotoCount(answers) { return Object.keys(answers || {}).reduce(function (n, k) { return n + answerPhotoIds(answers[k]).length; }, 0); }
  function photoKey(a, id) { return 'answer-photo:' + a.id + ':' + id; }
  // Stored record: the image plus what identifies it. Older versions stored the bare image.
  function photoBlob(rec) { return rec && rec.blob ? rec.blob : (rec instanceof global.Blob ? rec : null); }
  function photoAnswerControl(i, get, set, c) {
    var wrap = h('div', { class: 'tmhw-photo-answer' });
    var head = h('div', { class: 'tmhw-photo-head' },
      h('strong', { text: 'Handwritten work' }),
      h('p', { class: 'tmhw-photo-hint', text: 'Attach photographs of your calculations, diagrams or handwritten answers. Optional, up to ' + photoLimit(c.attempt.assignment.questions[i].type) + ' for this question.' }));
    var picker = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, class: 'tmhw-photo-picker', disabled: !!c.attempt.submitting, 'aria-label': 'Add photos of handwritten working' });
    var list = h('div', { class: 'tmhw-photo-list' });
    var errorLine = h('p', { class: 'tmhw-photo-error', role: 'alert', hidden: true });
    function complain(message) { errorLine.textContent = message; errorLine.hidden = false; }
    function removePhoto(id) {
      var a = c.attempt;
      if (!a || a.submitting) return;
      var photos = answerPhotoIds(get()).filter(function (value) { return value !== id; });
      set(composeAnswer(get(), answerText(get()), photos));
      a.uploadedPhotoIds = (a.uploadedPhotoIds || []).filter(function (value) { return value !== id; });
      a.removedPhotoIds = union(a.removedPhotoIds, [id]);      // server copy is deleted now, or at the next chance
      c.store.remove(photoKey(a, id)).then(function () { return c.persistLocal(); }).then(function () { c.flushRemovedPhotos(a); });
      paint();
    }
    function paint() {
      clear(list);
      answerPhotoIds(get()).forEach(function (id, n) {
        var a = c.attempt;
        var state = (a.photoStatus || {})[id] || ((a.uploadedPhotoIds || []).indexOf(id) >= 0 ? 'verified' : 'local');
        var row = h('div', { class: 'tmhw-photo-item' },
          h('span', { class: 'tmhw-photo-name', text: 'Photo ' + (n + 1) }),
          h('span', { class: 'tmhw-photo-status' + (state === 'verified' ? ' is-ready' : state === 'failed' ? ' is-failed' : ''), 'data-photo': id, text: PHOTO_STATUS[state] }),
          h('button', { type: 'button', class: 'tmhw-photo-remove', disabled: !!a.submitting, text: 'Remove', onclick: function () { removePhoto(id); } }));
        list.appendChild(row);
        c.store.get(photoKey(a, id)).then(function (rec) {
          var blob = photoBlob(rec);
          if (blob && row.isConnected) row.insertBefore(h('img', { class: 'tmhw-photo-thumb', src: c.urlFor(blob), alt: 'Photo ' + (n + 1) + ' of handwritten work' }), row.firstChild);
        });
      });
    }
    picker.addEventListener('change', function () {
      var files = Array.prototype.slice.call(picker.files || []); picker.value = '';
      var a = c.attempt;
      if (!files.length || !a) return;
      errorLine.hidden = true;
      var limit = photoLimit(a.assignment.questions[i].type);
      var remaining = Math.min(limit - answerPhotoIds(get()).length, 16 - answerPhotoCount(a.answers));
      if (files.length > remaining) complain('Photo limit: ' + limit + ' for this question and 16 per homework.' + (remaining > 0 ? ' Only the first ' + remaining + ' were added.' : ''));
      files.slice(0, Math.max(0, remaining)).reduce(function (chain, file) {
        return chain.then(function () {
          return preparePhoto(file).then(function (blob) {
            return sha256Hex(blob).then(function (hash) {
              if (c.attempt !== a || a.submitting || answerPhotoIds(get()).length >= photoLimit(c.attempt.assignment.questions[i].type)) return;
              var id = randomId('p_');
              var record = { photoId: id, assignmentId: a.id, questionId: String(i), studentId: (c.identity && (c.identity.studentId || c.identity.uid)) || '',
                contentType: blob.type, size: blob.size, sha256: hash, blob: blob, status: 'local', createdAt: new Date().toISOString() };
              return c.store.put(photoKey(a, id), record).then(function () {
                set(composeAnswer(get(), answerText(get()), answerPhotoIds(get()).concat(id))); paint();
              });
            });
          });
        }).catch(function (error) { complain(error && error.message ? error.message : 'A photo could not be added.'); });
      }, Promise.resolve());
    });
    wrap.appendChild(head);
    wrap.appendChild(h('label', { class: 'tmhw-photo-label' }, h('span', { text: 'Add photo' }), picker));
    wrap.appendChild(list); wrap.appendChild(errorLine); paint();
    return wrap;
  }
  function textInput(multiline, i, get, set, extra, c) {
    var el = h(multiline ? 'textarea' : 'input', Object.assign({ class: 'tmhw-input', 'aria-labelledby': 'tmhw-q' + i, maxlength: multiline ? 20000 : 500 }, extra || {}));
    if (multiline) el.rows = 6;
    el.value = answerText(get());
    el.addEventListener('input', function () { set(composeAnswer(get(), el.value, answerPhotoIds(get()))); });
    var wrap = h('div', { class: 'tmhw-answer-editor' }, el);
    if (c && PHOTO_QUESTION_TYPES[c.attempt.assignment.questions[i].type] && !c.attempt.locked) wrap.appendChild(photoAnswerControl(i, get, set, c));
    return wrap;
  }

  var BUILTIN = {
    multiple_choice: function (q, i, get, set) {
      return h('div', { class: 'tmhw-choices', role: 'radiogroup' }, (q.options || []).map(function (o, k) {
        return choice('radio', 'q' + i, o, get() === k, function (on) { if (on) set(k); });
      }));
    },
    multiple_select: function (q, i, get, set) {
      return h('div', { class: 'tmhw-choices' }, (q.options || []).map(function (o, k) {
        return choice('checkbox', 'q' + i + '-' + k, o, (get() || []).indexOf(k) >= 0, function (on) {
          var cur = (get() || []).slice(), at = cur.indexOf(k);
          if (on && at < 0) cur.push(k); if (!on && at >= 0) cur.splice(at, 1);
          set(cur.sort(function (x, y) { return x - y; }));
        });
      }));
    },
    true_false: function (q, i, get, set) {
      return h('div', { class: 'tmhw-choices', role: 'radiogroup' },
        choice('radio', 'q' + i, 'True', get() === 'true', function (on) { if (on) set('true'); }),
        choice('radio', 'q' + i, 'False', get() === 'false', function (on) { if (on) set('false'); }));
    },
    short_answer: function (q, i, get, set, c) { return textInput(false, i, get, set, null, c); },
    fill_blank: function (q, i, get, set, c) { return textInput(false, i, get, set, { placeholder: 'Type the missing words' }, c); },
    long_answer: function (q, i, get, set, c) { return textInput(true, i, get, set, null, c); },
    paper_question: function (q, i, get, set, c) {
      var parts = q.parts || [], choiceParts = [];
      parts.forEach(function (p, pi) { if (p.choice) choiceParts.push({ part: p, index: pi }); });
      var mode = q.answerMode || 'both';
      var wrap = h('div', { class: 'tmhw-paper-answer' });
      if (choiceParts.length && mode !== 'photo') wrap.appendChild(choiceGrid(q, get, set, c, choiceParts));
      var onlyTaps = choiceParts.length === parts.length && mode === 'grid';
      if (!onlyTaps) wrap.appendChild(textInput(true, i, get, set, { placeholder: choiceParts.length ? 'Write the other answers here, or attach photos of your sheet.' : 'Write your answers here. You may attach photos of your working.' }, c));
      return wrap;
    },
    numerical: function (q, i, get, set, c) {
      return h('div', { class: 'tmhw-row' }, textInput(false, i, get, set, { inputmode: 'decimal', autocomplete: 'off', placeholder: 'Type a number' }, c), q.unit ? h('span', { class: 'tmhw-unit', text: q.unit }) : null);
    },
    matching: function (q, i, get, set) {
      var cur = (get() || []).slice();
      while (cur.length < (q.left || []).length) cur.push(-1);
      return h('div', { class: 'tmhw-match' }, (q.left || []).map(function (l, k) {
        var sel = h('select', { class: 'tmhw-input', 'aria-label': 'Match for ' + l });
        sel.appendChild(h('option', { value: '-1', text: 'Choose…' }));
        (q.right || []).forEach(function (r, n) { sel.appendChild(h('option', { value: String(n), text: r, selected: cur[k] === n })); });
        sel.addEventListener('change', function () { cur[k] = Number(sel.value); set(cur.slice()); });
        return h('div', { class: 'tmhw-match-row' }, h('span', { text: l }), sel);
      }));
    },
    ordering: function (q, i, get, set, c) {
      var items = q.items || [];
      var wrap = h('div', { class: 'tmhw-order' });
      function paint() {
        var order = Array.isArray(get()) && get().length === items.length ? get().slice() : items.map(function (_, k) { return k; });
        clear(wrap);
        var ul = h('ol', { class: 'tmhw-order-list' });
        order.forEach(function (idx, pos) {
          ul.appendChild(h('li', null, h('span', { text: items[idx] }),
            h('span', { class: 'tmhw-order-btns' },
              h('button', { class: 'tmhw-icon', type: 'button', 'aria-label': 'Move up', disabled: pos === 0, onclick: function () { swap(pos, pos - 1); } }, '↑'),
              h('button', { class: 'tmhw-icon', type: 'button', 'aria-label': 'Move down', disabled: pos === order.length - 1, onclick: function () { swap(pos, pos + 1); } }, '↓'))));
        });
        function swap(a, b) { var t = order[a]; order[a] = order[b]; order[b] = t; set(order.slice()); paint(); }
        wrap.appendChild(ul);
        if (!Array.isArray(get())) wrap.appendChild(h('button', { class: 'tmhw-btn tmhw-btn-sm tmhw-btn-ghost', type: 'button', onclick: function () { set(order.slice()); paint(); } }, 'Keep this order'));
      }
      paint();
      return wrap;
    },
    diagram: function (q, i, get, set, c) {
      var box = h('div', { class: 'tmhw-diagram' });
      var viewer = registry.diagram;
      var ref = q.diagram && q.diagram.packageResource;
      if (viewer && ref) {
        try { box.appendChild(viewer({ assignment: c.attempt.assignment, question: q, resourceId: ref, data: c.svc.data, urlFor: function (b) { return c.urlFor(b); } })); }
        catch (e) { box.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-error', text: 'The diagram could not be shown.' })); }
      } else if (ref) {
        box.appendChild(h('p', { class: 'tmhw-notice tmhw-notice-warn', text: 'The diagram viewer has not loaded yet. You can still write your answer below.' }));
      }
      if (q.mode === 'draw') box.appendChild(h('p', { class: 'tmhw-muted', text: 'Describe your drawing in words below. Drawing answers are coming soon.' }));
      box.appendChild(textInput(true, i, get, set, { placeholder: 'Type your answer' }));
      return box;
    }
  };

  /* ═══ 7. Local-first answers + sync ══════════════════════════════════ */

  P.setAnswer = function (i, value) {
    var c = this, a = c.attempt;
    if (!a || a.locked) return;
    if (value == null || value === '') delete a.answers[i]; else a.answers[i] = value;
    a.version++; a.dirty = true;
    var err = global.document.getElementById('tmhw-err' + i); if (err) err.hidden = true;
    c.setSave('saving-local');
    c.paintProgress();
    c.later('local', LOCAL_DELAY, function () { c.persistLocal().then(function () { if (c.attempt === a) c.setSave(c.online ? 'saved-local' : 'offline'); }); });
    c.syncSoon(SYNC_DELAY);
  };

  P.persistLocal = function () {
    var c = this, a = c.attempt;
    if (!a || !c.store) return Promise.resolve();
    c.state.drafts[a.id] = Object.keys(a.answers).length > 0;
    return c.store.put('draft:' + a.id, { answers: clone(a.answers), uploadedPhotoIds: (a.uploadedPhotoIds || []).slice(), removedPhotoIds: (a.removedPhotoIds || []).slice(), baseRevision: a.baseRevision, dirty: a.dirty, assignmentRevision: a.assignment.revision || 0, updatedAt: new Date().toISOString() });
  };
  P.flushLocalOnly = function () { try { if (this.attempt && this.attempt.dirty) this.persistLocal(); } catch (e) {} };
  P.flushNow = function () {
    var c = this;
    c.flushLocalOnly();
    if (c.attempt && c.attempt.dirty && c.online) c.syncNow();
  };

  P.syncSoon = function (ms) { var c = this; c.later('sync', ms, function () { c.syncNow(); }); };

  P.syncNow = function () {
    var c = this, a = c.attempt;
    if (!a || a.syncing || !a.dirty || a.locked || a.conflict) return Promise.resolve();
    if (!c.online) { c.setSave('offline'); return Promise.resolve(); }
    a.syncing = true; c.cancel('sync');
    var v = a.version, base = a.baseRevision, snapshot = withoutPhotos(clone(a.answers), a.uploadedPhotoIds || []);
    var held = !same(snapshot, a.answers);   // photos still only on this device: stay "dirty" so this copy wins next time
    c.setSave('syncing');
    return c.persistLocal().then(function () {
      return c.call(function () { return c.svc.submissions.saveDraft(a.id, { baseRevision: base, assignmentRevision: a.assignment.revision || 0, answers: snapshot }); });
    }).then(function (res) {
      if (c.attempt !== a) return;
      a.syncing = false; a.retries = 0;
      a.baseRevision = (res && res.revision) || base + 1;
      if (a.version !== v) { c.setSave('saving-local'); c.syncSoon(300); }
      else if (held) c.setSave('saved-photos');
      else { a.dirty = false; c.setSave('saved-server'); }
      c.persistLocal();
    }).catch(function (err) {
      if (err.stale || c.attempt !== a) { a.syncing = false; return; }
      a.syncing = false;
      var info = classify(err);
      c.log('sync', err);
      if (info.code === 'conflict') {
        return c.call(function () { return c.svc.submissions.loadDraft(a.id); }).then(function (remote) {
          if (c.attempt !== a) return;
          if (!remote || same(cleanAnswers(a.assignment, remote.answers), withoutPhotos(a.answers, a.uploadedPhotoIds || []))) { a.baseRevision = (remote && remote.revision) || a.baseRevision; a.dirty = held; c.setSave(held ? 'saved-photos' : 'saved-server'); c.persistLocal(); }
          else { a.conflict = remote; c.paintViewer(); c.setSave('sync-failed'); }
        }).catch(function () { c.setSave('sync-failed'); });
      }
      if (info.retryable && a.retries < MAX_AUTO_RETRIES) {
        a.retries++;
        c.setSave(c.online ? 'sync-retry' : 'offline');
        c.later('sync', backoff(a.retries), function () { c.syncNow(); });
      } else {
        a.saveMsg = info.message; c.setSave('sync-failed');
      }
    });
  };

  P.setSave = function (state) { if (this.attempt) { this.attempt.save = state; this.paintSave(); } };
  P.paintSave = function () {
    var a = this.attempt, el = global.document.getElementById('tmhw-save');
    if (!a || !el) return;
    var map = {
      idle: ['', ''], 'saving-local': ['Saving on this device…', 'busy'], 'saved-local': ['Saved on this device · not sent yet', 'warn'],
      'saved-photos': ['Answers saved to school · photos send at hand-in', 'ok'],
      syncing: ['Sending to school…', 'busy'], 'saved-server': ['Saved to school', 'ok'], 'sync-retry': ['Could not send. Trying again…', 'warn'],
      offline: ['Offline · saved on this device', 'warn'], 'sync-failed': ['Not sent to school · saved on this device', 'bad']
    };
    var m = map[a.save] || map.idle;
    clear(el); el.className = 'tmhw-save' + (m[1] ? ' tmhw-save-' + m[1] : '');
    el.appendChild(document.createTextNode(m[0]));
    if (a.save === 'sync-failed' && !a.conflict) {
      var self = this;
      el.appendChild(h('button', { class: 'tmhw-link', type: 'button', onclick: function () { a.retries = 0; self.syncNow(); } }, ' Try again'));
    }
  };

  /* ═══ 8. Submission: idempotent, never a false "Submitted" ═══════════ */

  P.validateForSubmit = function () {
    var a = this.attempt, firstBad = -1;
    (a.assignment.questions || []).forEach(function (q, i) {
      var bad = q.required && !isAnswered(q, a.answers[i]);
      var err = global.document.getElementById('tmhw-err' + i);
      if (err) { err.hidden = !bad; err.textContent = bad ? 'Please answer this question.' : ''; }
      if (bad && firstBad < 0) firstBad = i;
    });
    return firstBad;
  };

  P.askSubmit = function () {
    var c = this, a = c.attempt;
    if (!a || a.locked || (a.sub && a.sub.state !== 'failed') || a.submitting) return;
    if (a.assignment.status === 'closed') return;
    var bad = c.validateForSubmit();
    if (bad >= 0) {
      var el = global.document.getElementById('tmhw-q' + bad);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    var qs = a.assignment.questions || [], blanks = qs.filter(function (q, i) { return !isAnswered(q, a.answers[i]); }).length;
    var overlay = h('div', { class: 'tmhw-modal-back' });
    var close = function () { overlay.remove(); };
    overlay.appendChild(h('div', { class: 'tmhw-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tmhw-modal-t' },
      h('h2', { id: 'tmhw-modal-t', class: 'tmhw-h2', text: 'Hand in this homework?' }),
      h('p', { class: 'tmhw-text', text: blanks ? blanks + ' question' + (blanks === 1 ? ' is' : 's are') + ' not answered. Once you hand in, you cannot change your answers.' : 'Once you hand in, you cannot change your answers.' }),
      h('div', { class: 'tmhw-row tmhw-end' },
        h('button', { class: 'tmhw-btn tmhw-btn-ghost', type: 'button', onclick: close }, 'Keep working'),
        h('button', { class: 'tmhw-btn tmhw-btn-primary', type: 'button', onclick: function () { close(); c.beginSubmit(); } }, 'Hand in'))));
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    c.root.appendChild(overlay);
    var first = overlay.querySelector('button'); if (first) first.focus();
  };

  P.setPhotoStatus = function (a, id, state) {
    var c = this;
    a.photoStatus = a.photoStatus || {}; a.photoStatus[id] = state;
    Array.prototype.forEach.call(c.root.querySelectorAll('[data-photo="' + id + '"]'), function (el) {
      el.textContent = PHOTO_STATUS[state];
      el.className = 'tmhw-photo-status' + (state === 'verified' ? ' is-ready' : state === 'failed' ? ' is-failed' : '');
    });
    c.store.get(photoKey(a, id)).then(function (rec) { if (rec && rec.blob) { rec.status = state === 'verifying' ? 'uploaded' : state; return c.store.put(photoKey(a, id), rec); } }).catch(function () {});
  };

  // Delete server copies of photos the student removed. Failures stay queued and never block hand-in.
  P.flushRemovedPhotos = function (a) {
    var c = this, api = c.svc.submissions;
    if (!c.online || !api || typeof api.removeAnswerPhoto !== 'function') return Promise.resolve();
    return (a.removedPhotoIds || []).slice().reduce(function (chain, id) {
      return chain.then(function () {
        var done = function () { a.removedPhotoIds = (a.removedPhotoIds || []).filter(function (x) { return x !== id; }); };
        return c.call(function () { return api.removeAnswerPhoto(a.id, id); }).then(done, function (err) {
          if (err && err.code === 'closed') done();          // already handed in: nothing left to change
        });
      });
    }, Promise.resolve()).then(function () { if (c.attempt === a && !a.locked) return c.persistLocal(); }).catch(function () {});
  };

  // Every referenced photo is confirmed with the server before hand-in; missing ones are uploaded from this device.
  P.ensureAnswerPhotosUploaded = function (a) {
    var c = this, api = c.svc.submissions;
    var ids = union(allPhotoIds(cleanAnswers(a.assignment, a.answers)), []);
    var photoError = function (err) { if (err && typeof err === 'object') err.photo = true; return err; };
    var local = function (message) { var e = new Error(message); e.code = 'invalid'; return photoError(e); };
    return c.flushRemovedPhotos(a).then(function () {
      return ids.reduce(function (chain, id, n) {
        return chain.then(function () {
          if (!api || typeof api.verifyAnswerPhotos !== 'function' || typeof api.uploadAnswerPhoto !== 'function') throw local('Photo uploads are not available right now.');
          c.setPhotoStatus(a, id, 'verifying');
          // Ask first: a timed-out or interrupted upload may already be stored, so it is not sent twice.
          return c.call(function () { return api.verifyAnswerPhotos(a.id, [id]); }).catch(function (verifyError) {
            if (['not_found', 'missing', 'corrupt'].indexOf(verifyError && verifyError.code) < 0) throw verifyError;
            return c.store.get(photoKey(a, id)).then(function (rec) {
              var blob = photoBlob(rec);
              if (!blob) throw local('Photo ' + (n + 1) + ' is no longer on this device. Remove it and add it again.');
              return c.call(function () { return api.uploadAnswerPhoto(a.id, id, blob, function (stage) { c.setPhotoStatus(a, id, stage); }); });
            });
          }).then(function () {
            a.uploadedPhotoIds = union(a.uploadedPhotoIds, [id]);
            c.setPhotoStatus(a, id, 'verified');
            return c.persistLocal();
          }, function (err) {
            a.uploadedPhotoIds = (a.uploadedPhotoIds || []).filter(function (x) { return x !== id; });
            c.setPhotoStatus(a, id, 'failed');
            throw photoError(err);
          });
        });
      }, Promise.resolve());
    }).then(function () { return c.persistLocal(); });
  };

  P.beginSubmit = function () {
    var c = this, a = c.attempt;
    if (!a || a.submitting) return;
    a.submitting = true; c.cancel('sync'); c.paintViewer();
    c.ensureAnswerPhotosUploaded(a).then(function () {
      if (c.attempt !== a) return;
      var rec = (a.sub && a.sub.state === 'failed' && a.sub.retryable) ? a.sub : null;
      rec = rec || { submissionId: randomId('s_'), assignmentId: a.id, assignmentRevision: a.assignment.revision || 0, answers: cleanAnswers(a.assignment, a.answers), state: 'pending', createdAt: new Date().toISOString() };
      rec.state = 'pending'; delete rec.message; a.sub = rec;
      return c.store.put('submission:' + a.id, clone(rec)).catch(function () {}).then(function () {
        if (c.attempt !== a) return;
        a.submitting = false; c.paintViewer(); c.resolveSubmission(a);
      });
    }).catch(function (error) {
      if (c.attempt !== a) return;
      a.submitting = false; c.paintViewer(); var info = classify(error);
      c.body.insertBefore(h('p', { class: 'tmhw-notice tmhw-notice-error', role: 'alert', text: 'Not handed in yet. ' + info.message + ' Your answers and photos are saved on this device. Try handing in again.' }), c.body.firstChild);
    });
  };

  // Send (or re-check) until the server confirms or refuses. Same id every time.
  P.resolveSubmission = function (a, manual) {
    var c = this;
    var rec = a && a.sub;
    if (!rec || rec.state === 'confirmed') return Promise.resolve();
    return c.once('submit:' + rec.submissionId, function () { return c.runSubmission(a, rec, manual); }).catch(function () {});
  };

  P.runSubmission = function (a, rec, manual) {
    var c = this, tries = 0;
    function step() {
      if (!c.alive || c.attempt !== a) return Promise.resolve();
      if (!c.online) { rec.state = 'pending'; c.store.put('submission:' + a.id, clone(rec)); c.paintViewer(); return Promise.resolve(); }   // waits for the 'online' event
      // If we may already have sent it, ask the server first. Never send a second copy blindly.
      var ask = rec.state === 'unknown' || rec.sent
        ? c.call(function () { return c.svc.submissions.getSubmission(a.id, rec.submissionId); }).catch(function (e) { if (e.stale) throw e; return undefined; })
        : Promise.resolve(null);
      return ask.then(function (found) {
        if (found && found.submissionId) return confirm(found);
        if (found === undefined) return retryLater(true);      // could not even ask: still unknown
        rec.state = 'sending'; rec.sent = true; c.paintViewer();
        return c.store.put('submission:' + a.id, clone(rec)).catch(function () {}).then(function () {
          return c.call(function () { return c.svc.submissions.submit(a.id, { submissionId: rec.submissionId, assignmentRevision: rec.assignmentRevision, answers: rec.answers }); });
        }).then(confirm, function (err) {
          if (err.stale) throw err;
          var info = classify(err);
          c.log('submit', err);
          if (info.code === 'not_ready' || info.code === 'conflict' || info.code === 'closed' || info.code === 'forbidden' || info.code === 'expired' || info.code === 'invalid' || info.code === 'not_found' || info.code === 'photos_pending') {
            rec.state = 'failed'; rec.retryable = false;
            rec.message = info.code === 'closed' || info.code === 'expired' ? 'This homework is no longer accepting work, so it could not be handed in. Your answers are still saved.' : info.message;
            rec.sent = false;
            c.store.put('submission:' + a.id, clone(rec)); c.paintViewer(); return;
          }
          if (info.code === 'auth') { rec.state = 'unknown'; c.store.put('submission:' + a.id, clone(rec)); return; }
          return retryLater(info.retryable || true);
        });
      });
    }
    function retryLater() {
      rec.state = 'unknown';
      c.store.put('submission:' + a.id, clone(rec)).catch(function () {});
      c.paintViewer();
      if (++tries > MAX_AUTO_RETRIES || manual === 'once') return Promise.resolve();
      return new Promise(function (resolve) { c.later('submit:' + rec.submissionId, backoff(tries), function () { resolve(step()); }); });
    }
    function confirm(receipt) {
      if (!c.alive) return;
      rec.state = 'confirmed';
      var r = { assignmentId: a.id, submissionId: receipt.submissionId || rec.submissionId, receivedAt: receipt.receivedAt, status: receipt.status || 'submitted', late: !!receipt.late };
      c.state.subs[a.id] = r;
      c.store.remove('submission:' + a.id); c.store.remove('draft:' + a.id);
      Object.keys(a.answers || {}).forEach(function (key) { answerPhotoIds(a.answers[key]).forEach(function (photoId) { c.releasePhoto(a.id, photoId); }); });
      c.state.drafts[a.id] = false;
      if (c.attempt === a) { a.locked = { receipt: r }; a.sub = null; a.dirty = false; c.paintViewer(); }
    }
    return step();
  };

  // A handed-in photo leaves the draft store, but stays on the device for when the work comes back marked.
  P.releasePhoto = function (assignmentId, photoId) {
    var store = this.store, keep = this.svc.submissions.keepPhoto, key = 'answer-photo:' + assignmentId + ':' + photoId;
    var kept = keep ? store.get(key).then(function (rec) { return rec && rec.blob ? keep(photoId, rec.blob) : null; }).catch(function () {}) : Promise.resolve();
    kept.then(function () { return store.remove(key); }).catch(function () {});
  };

  // On sign-in or reconnect: finish any submission left half-way on this device.
  P.resumePending = function () {
    var c = this;
    if (!c.store || !c.online || !c.identity) return Promise.resolve();
    var targets = c.state.assignments.slice();
    return Promise.all(targets.map(function (as) {
      return c.store.get('submission:' + as.id).then(function (rec) {
        if (!rec || rec.state === 'confirmed' || rec.state === 'failed') return;
        if (c.attempt && c.attempt.id === as.id) return c.resolveSubmission(c.attempt);
        var shell = { id: as.id, assignment: as, sub: rec, answers: rec.answers, dirty: false };
        return c.runBackground(shell, rec);
      }).catch(function () {});
    }));
  };
  // Resolve a stored submission without opening the assignment.
  P.runBackground = function (shell, rec) {
    var c = this, g = c.generation;
    rec.state = 'unknown';
    return c.call(function () { return c.svc.submissions.getSubmission(shell.id, rec.submissionId); }).then(function (found) {
      if (found && found.submissionId) return found;
      return c.call(function () { return c.svc.submissions.submit(shell.id, { submissionId: rec.submissionId, assignmentRevision: rec.assignmentRevision, answers: rec.answers }); });
    }).then(function (receipt) {
      if (g !== c.generation) return;
      c.state.subs[shell.id] = { assignmentId: shell.id, submissionId: receipt.submissionId || rec.submissionId, receivedAt: receipt.receivedAt, status: receipt.status || 'submitted', late: !!receipt.late };
      c.store.remove('submission:' + shell.id); c.store.remove('draft:' + shell.id);
      allPhotoIds(rec.answers).forEach(function (photoId) { c.releasePhoto(shell.id, photoId); });
      c.paintList();
    }).catch(function () { /* stays on the device; tried again next time */ });
  };


  /* ═══ 9. Shared Render service bridge ═══════════════════════════════════
     Both TeachMate and TeachMate Office use the same Render base URL.
     Firebase ID tokens are attached to protected requests. Render, not this
     browser module, decides whether the student may read or submit.

     The Office bootstrap passes:
       render: {
         backendUrl: 'https://teachmate-homework.onrender.com',
         auth: existingFirebaseAuth,
         enableSubmissionEndpoint: true
       }
     The Office integration enables submission only against the matching deployed Render route.
  */
  function createRenderClient(options) {
    options = options || {};
    var baseUrl = String(options.backendUrl || (global.TEACHMATE_HOMEWORK_CONFIG && global.TEACHMATE_HOMEWORK_CONFIG.backendUrl) || '').trim().replace(/\/+$/, '');
    var auth = options.auth;
    var fetcher = options.fetch || global.fetch;
    var getAssignment = options.getAssignment;
    var enableSubmissionEndpoint = options.enableSubmissionEndpoint === true;
    var submissionPath = options.submissionPath || '/homework/submissions';
    // Optional extra request headers (an independent teacher's workspace and class). Empty for school students.
    var extraHeaders = typeof options.getHeaders === 'function' ? options.getHeaders : function () { return {}; };

    function fail(code, message, details) {
      var e = new Error(message); e.code = code;
      if (details !== undefined) e.details = details;
      return e;
    }
    function ready() {
      if (!baseUrl) throw fail('not_configured', 'The shared Render homework URL has not been configured.');
      if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/localhost(?::\d+)?$/i.test(baseUrl)) throw fail('configuration', 'The Render homework URL must use HTTPS.');
      if (!auth || !auth.currentUser) throw fail('auth', 'Please sign in with your student account.');
      if (auth.currentUser.isAnonymous || typeof auth.currentUser.getIdToken !== 'function') throw fail('auth', 'A signed-in school account is required.');
      if (typeof fetcher !== 'function') throw fail('not_supported', 'This browser cannot connect to the homework service.');
      if (global.navigator && global.navigator.onLine === false) throw fail('offline', 'You are offline.');
    }
    function serverError(response, body) {
      var code = body && body.code;
      if (!code) code = response.status === 401 ? 'auth' : response.status === 403 ? 'forbidden' : response.status === 404 ? 'not_found' : response.status === 409 ? 'conflict' : response.status === 429 ? 'rate_limited' : response.status >= 400 && response.status < 500 ? 'invalid' : 'server';
      return fail(code, body && body.error || 'The homework service refused the request (' + response.status + ').', { status: response.status });
    }
    async function call(method, path, body, timeoutMs) {
      ready();
      var user = auth.currentUser;
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = controller ? global.setTimeout(function () { controller.abort(); }, timeoutMs || 20000) : null;
      try {
        async function send(forceRefresh) {
          var token = await user.getIdToken(!!forceRefresh);
          var headers = Object.assign({ Authorization: 'Bearer ' + token, Accept: 'application/json' }, extraHeaders());
          var init = { method: method, headers: headers, credentials: 'omit', cache: 'no-store' };
          if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
          if (controller) init.signal = controller.signal;
          return fetcher(baseUrl + path, init);
        }
        var response;
        try {
          response = await send(false);
          if (response.status === 401) response = await send(true);
        } catch (e) {
          if (e && e.name === 'AbortError') throw fail('timeout', 'The homework service took too long to respond.');
          if (e && e.code) throw e;
          throw fail('network', 'Could not reach the shared Render homework service.', { cause: e });
        }
        var raw = await response.text();
        var data = {};
        if (raw) {
          try { data = JSON.parse(raw); }
          catch (_) { throw fail('invalid_response', 'The homework service returned an unreadable response.'); }
        }
        if (!response.ok) throw serverError(response, data);
        return data;
      } finally {
        if (timer !== null) global.clearTimeout(timer);
      }
    }
    async function uploadPhotoBytes(assignmentId, photoId, blob, hash) {
      ready();
      var user = auth.currentUser;
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = controller ? global.setTimeout(function () { controller.abort(); }, 90000) : null;
      var path = '/homework/answer-photos/upload?assignmentId=' + encodeURIComponent(String(assignmentId)) +
        '&photoId=' + encodeURIComponent(String(photoId)) + '&sha256=' + encodeURIComponent(String(hash));
      try {
        async function send(forceRefresh) {
          var token = await user.getIdToken(!!forceRefresh);
          var init = {
            method: 'POST',
            headers: Object.assign({ Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': blob.type }, extraHeaders()),
            body: blob, credentials: 'omit', cache: 'no-store'
          };
          if (controller) init.signal = controller.signal;
          return fetcher(baseUrl + path, init);
        }
        var response;
        try {
          response = await send(false);
          if (response.status === 401) response = await send(true);
        } catch (e) {
          if (e && e.name === 'AbortError') throw fail('timeout', 'The photo upload took too long. Your saved answers are still on this device.');
          if (e && e.code) throw e;
          throw fail('network', 'Could not reach the homework service to upload the photo.', { cause: e });
        }
        var raw = await response.text(), data = {};
        if (raw) {
          try { data = JSON.parse(raw); }
          catch (_) { throw fail('invalid_response', 'The homework service returned an unreadable photo-upload response.'); }
        }
        if (!response.ok) throw serverError(response, data);
        return data;
      } finally {
        if (timer !== null) global.clearTimeout(timer);
      }
    }

    async function getResource(assignmentId, resourceId) {
      if (typeof getAssignment !== 'function') throw fail('not_configured', 'The published-assignment reader has not been connected.');
      var assignment = await getAssignment(assignmentId);
      if (!assignment) throw fail('not_found', 'This homework could not be found.');
      var meta = assignment.resources && assignment.resources[resourceId];
      if (!meta) throw fail('not_found', 'This file is not part of the published homework.');
      var signed = await call('POST', '/homework/resources/sign', { assignmentId: String(assignmentId), resourceIds: [String(resourceId)] });
      var item = signed && signed.urls && signed.urls[resourceId];
      if (!item || typeof item.url !== 'string' || !/^https:\/\//i.test(item.url)) throw fail('invalid_response', 'Render did not return a valid temporary download URL.');
      var response;
      try {
        response = await fetcher(item.url, { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
      } catch (e) { throw fail('network', 'The homework file could not be downloaded.', { cause: e }); }
      if (!response.ok) throw fail(response.status === 403 || response.status === 404 ? 'resource_unavailable' : 'storage', 'The homework file could not be downloaded.');
      var blob = await response.blob();
      if (blob.size > 15 * 1024 * 1024) throw fail('invalid', 'The homework file is larger than the permitted size.');
      if (Number.isFinite(Number(meta.size)) && blob.size !== Number(meta.size)) throw fail('corrupt', 'The downloaded file is incomplete.');
      if (meta.sha256) {
        if (!global.crypto || !global.crypto.subtle) throw fail('integrity_unavailable', 'This browser cannot verify the downloaded file.');
        var digest = await global.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        var hash = Array.prototype.map.call(new Uint8Array(digest), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        if (hash.toLowerCase() !== String(meta.sha256).toLowerCase()) throw fail('corrupt', 'The downloaded file does not match the version published by your teacher.');
      }
      return blob;
    }
    async function getDiagram(assignmentId, packageResourceId) {
      var packageBlob = await getResource(assignmentId, packageResourceId);
      var pkg;
      try { pkg = JSON.parse(await packageBlob.text()); }
      catch (_) { throw fail('corrupt', 'The diagram information could not be read.'); }
      var imageId = pkg && pkg.image && pkg.image.resourceId;
      if (!pkg || pkg.schema !== 'teachmate.diagram-package' || !imageId || !pkg.diagram) throw fail('corrupt', 'The diagram package is incomplete.');
      if (Number(pkg.version) > 1) throw fail('invalid', 'This diagram was created with a newer version of TeachMate.');
      var imageBlob = await getResource(assignmentId, imageId);
      return { package: pkg, imageBlob: imageBlob, diagram: pkg.diagram, redacted: !!pkg.redacted };
    }
    async function submit(assignmentId, payload) {
      if (!enableSubmissionEndpoint) throw fail('not_ready', 'Student submission is not enabled on the shared Render service yet. Your answers remain saved on this device.');
      payload = payload || {};
      if (!payload.submissionId) throw fail('invalid', 'A stable submission ID is required for safe retries.');
      var body = {
        assignmentId: String(assignmentId),
        submissionId: String(payload.submissionId),
        assignmentRevision: Number(payload.assignmentRevision) || 0,
        answers: payload.answers || {}
      };
      if (JSON.stringify(body).length > 900 * 1024) throw fail('invalid', 'The submission is too large.');
      try {
        var receipt = await call('POST', submissionPath, body, 30000);
        if (receipt.submissionId && receipt.submissionId !== body.submissionId) throw fail('invalid_response', 'Render returned a different submission reference.');
        return receipt;
      } catch (e) {
        if (e.code === 'network' || e.code === 'timeout') {
          e.outcomeUnknown = true;
          e.submissionId = body.submissionId;
        }
        throw e;
      }
    }
    return Object.freeze({
      baseUrl: baseUrl,
      isConfigured: function () { return !!baseUrl && !!auth && typeof fetcher === 'function'; },
      health: function () { return call('GET', '/health'); },
      getResource: getResource,
      getDiagram: getDiagram,
      uploadAnswerPhoto: async function (assignmentId, photoId, blob, onStage) {
        var stage = typeof onStage === 'function' ? onStage : function () {};
        if (!enableSubmissionEndpoint) throw fail('not_ready', 'Photo submission is not enabled on the homework service yet.');
        if (!PHOTO_ID_PATTERN.test(String(photoId)) || !blob || !blob.size || blob.size > 3 * 1024 * 1024 || !/^image\/(jpeg|png|webp)$/i.test(blob.type || '')) throw fail('invalid', 'Choose a JPEG, PNG or WebP photo no larger than 3 MB.');
        if (!global.crypto || !global.crypto.subtle) throw fail('integrity_unavailable', 'This browser cannot verify the photo upload.');
        var digest = await global.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        var hash = Array.prototype.map.call(new Uint8Array(digest), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        stage('registering');
        // long timeout: a sleeping Render service can take about a minute to wake
        var registered = await call('POST', '/homework/answer-photos/sign', { assignmentId: String(assignmentId), photos: [{ id: String(photoId), size: blob.size, contentType: blob.type, sha256: hash }] }, 75000);
        if (!registered || !Array.isArray(registered.registered) || registered.registered.indexOf(String(photoId)) < 0) {
          throw fail('invalid_response', 'The homework service did not register this photo.');
        }
        stage('uploading');
        await uploadPhotoBytes(assignmentId, photoId, blob, hash);
        stage('verifying');
        await call('POST', '/homework/answer-photos/verify', { assignmentId: String(assignmentId), photoIds: [String(photoId)] }, 60000);
        return { photoId: photoId, verified: true };
      },
      verifyAnswerPhotos: function (assignmentId, photoIds) { return call('POST', '/homework/answer-photos/verify', { assignmentId: String(assignmentId), photoIds: photoIds }, 75000); },
      removeAnswerPhoto: function (assignmentId, photoId) { return call('POST', '/homework/answer-photos/remove', { assignmentId: String(assignmentId), photoId: String(photoId) }); },
      answerPhotoUrls: function (assignmentId, photoIds) { return call('POST', '/homework/answer-photos/urls', { assignmentId: String(assignmentId), photoIds: photoIds }); },
      submit: submit
    });
  }

  /* ═══ 10. Public API ═════════════════════════════════════════════════ */

  function resolveContainer(c) {
    if (typeof c === 'string') return global.document.getElementById(c);
    return c && c.nodeType === 1 ? c : null;
  }
  function checkServices(s) {
    if (!s || typeof s !== 'object') return 'services are missing';
    if (!s.auth || typeof s.auth.currentIdentity !== 'function') return 'services.auth.currentIdentity is required';
    if (!s.data || typeof s.data.listAssignments !== 'function' || typeof s.data.getAssignment !== 'function') return 'services.data is incomplete';
    var sb = s.submissions;
    if (!sb || ['listMine', 'loadDraft', 'saveDraft', 'submit', 'getSubmission'].some(function (k) { return typeof sb[k] !== 'function'; })) return 'services.submissions is incomplete';
    return null;
  }

  var api = {
    version: VERSION,
    mount: function (context) {
      context = context || {};
      var root = resolveContainer(context.container);
      if (!root) return Promise.reject(new Error('TMHomework.mount: container not found'));
      var services = context.services;
      if (context.render) {
        try {
          var renderClient = createRenderClient({
            backendUrl: context.render.backendUrl,
            auth: context.render.auth || (services && services.firebaseAuth),
            fetch: context.render.fetch,
            getHeaders: context.render.getHeaders,
            getAssignment: services && services.data && services.data.getAssignment,
            enableSubmissionEndpoint: context.render.enableSubmissionEndpoint === true,
            submissionPath: context.render.submissionPath
          });
          services = Object.assign({}, services, {
            data: Object.assign({}, services.data, {
              getResource: renderClient.getResource,
              getDiagram: renderClient.getDiagram
            }),
            submissions: Object.assign({}, services.submissions, {
              // Final hand-in must go through Render; never fall back to a browser write.
              submit: renderClient.submit,
              // Photos travel browser -> Render -> private R2.
              uploadAnswerPhoto: renderClient.uploadAnswerPhoto,
              verifyAnswerPhotos: renderClient.verifyAnswerPhotos,
              removeAnswerPhoto: renderClient.removeAnswerPhoto,
              getAnswerPhotoUrls: renderClient.answerPhotoUrls
            })
          });
        } catch (e) {
          return Promise.reject(new Error('TMHomework.mount: Render connection could not be configured: ' + e.message));
        }
      }
      // Keep what the student has already opened on this device (offline-cache.js).
      if (global.TMOfflineCache) services = global.TMOfflineCache.wrap(services);
      var bad = checkServices(services);
      if (bad) return Promise.reject(new Error('TMHomework.mount: ' + bad));
      if (current) current.destroy();
      var ctrl = current = new Controller({ root: root, services: services });
      root.setAttribute('aria-busy', 'false');
      return ctrl.start(context.identity).then(function () {
        return { unmount: function () { if (current === ctrl) { current = null; } ctrl.destroy(); } };
      });
    },
    unmount: function () { if (current) { var c = current; current = null; c.destroy(); } },
    isMounted: function () { return !!(current && current.alive); },
    // Later components plug in here: register('question:diagram', fn) or register('diagram', fn).
    register: function (name, impl) { if (typeof impl === 'function') registry[String(name)] = impl; },
    // Creates the authenticated client for the SAME Render service as TeachMate.
    createRenderClient: createRenderClient
  };

  global.TMHomework = Object.freeze(api);
})(window);
