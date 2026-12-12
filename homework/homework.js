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
    diagram: 'Diagram', matching: 'Matching', ordering: 'Put in order', numerical: 'Number'
  };

  function isAnswered(q, v) {
    if (v == null) return false;
    switch (q.type) {
      case 'multiple_choice': return typeof v === 'number';
      case 'multiple_select': return Array.isArray(v) && v.length > 0;
      case 'true_false': return v === 'true' || v === 'false';
      case 'matching': return Array.isArray(v) && v.length === (q.left || []).length && v.every(function (x) { return typeof x === 'number' && x >= 0; });
      case 'ordering': return Array.isArray(v) && v.length === (q.items || []).length;
      default: return typeof v === 'string' && norm(v) !== '';
    }
  }
  function cleanAnswers(assignment, answers) {   // drop anything that is not a valid shape for its question
    var out = {};
    (assignment.questions || []).forEach(function (q, i) {
      var v = answers && answers[String(i)];
      if (v == null) return;
      if (q.type === 'multiple_choice' && typeof v === 'number') out[i] = v;
      else if (q.type === 'multiple_select' && Array.isArray(v)) out[i] = v.filter(function (x) { return typeof x === 'number'; });
      else if ((q.type === 'matching' || q.type === 'ordering') && Array.isArray(v)) out[i] = v.filter(function (x) { return typeof x === 'number'; });
      else if (typeof v === 'string') out[i] = v.slice(0, 20000);
    });
    return out;
  }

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
        assignment: assignment, id: id, answers: {}, baseRevision: 0, dirty: false, version: 0, syncedVersion: 0,
        syncing: false, retries: 0, save: 'idle', conflict: null, saveMsg: '', sub: pending || null, locked: false, remoteKnown: remote !== undefined
      };
      var sub = c.state.subs[id];
      if (sub && sub.submissionId && sub.status !== 'draft') a.locked = { receipt: sub };
      // Pick the starting answers: unsynced device edits win, otherwise the server copy, otherwise the device copy.
      if (local && local.dirty) {
        a.answers = cleanAnswers(assignment, local.answers); a.baseRevision = local.baseRevision || 0; a.dirty = true; a.version = 1;
        if (remote && remote.revision > a.baseRevision && !same(cleanAnswers(assignment, remote.answers), a.answers)) a.conflict = remote;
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
      as.allowLate && as.lateNote ? h('p', { class: 'tmhw-note', text: as.lateNote }) : null,
      as.instructions ? h('p', { class: 'tmhw-text', text: as.instructions }) : null,
      as.assessmentInstructions ? h('p', { class: 'tmhw-text tmhw-muted', text: as.assessmentInstructions }) : null,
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
        h('button', { class: 'tmhw-btn tmhw-btn-primary', id: 'tmhw-submit', type: 'button', disabled: closed || !!(sub && sub.state !== 'failed'), onclick: function () { c.askSubmit(); } }, 'Hand in homework')));
      c.paintProgress();
    }
    c.paintSave();
  };

  P.paintProgress = function () {
    var a = this.attempt; if (!a) return;
    var el = global.document.getElementById('tmhw-progress'); if (!el) return;
    var qs = a.assignment.questions || [], done = 0;
    qs.forEach(function (q, i) { if (isAnswered(q, a.answers[i])) done++; });
    el.textContent = done + ' of ' + qs.length + ' answered';
  };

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
    c.bellBtn = h('button', { class: 'tmhw-bell-btn', type: 'button', 'aria-label': 'Notifications', 'aria-haspopup': 'dialog', onclick: function () { c.openNotifications(); } },
      h('svg', { viewBox: '0 0 24 24', width: '20', height: '20', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }), c.bellBadge);
    c.bellBtn.firstChild.innerHTML = '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0"/>';
    c.paintBell();
    return c.bellBtn;
  };

  P.openNotifications = function () {
    var c = this, n = c.svc.notifications;
    var overlay = h('div', { class: 'tmhw-modal-back' });
    var close = function () { overlay.remove(); if (c.bellBtn) c.bellBtn.focus(); };
    var list = h('ul', { class: 'tmhw-nlist' });
    var status = h('p', { class: 'tmhw-muted', text: 'Loading…' });