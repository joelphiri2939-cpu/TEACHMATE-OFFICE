/*!
 * TeachMate Office: keep opened homework on this device
 * File: homework/offline-cache.js
 *
 * Things a student has already opened are saved in IndexedDB and read from there next time, so the
 * same marked work, photo, past paper or diagram is not downloaded (and charged as database reads) twice.
 *
 * What stays fresh, so changes made by other people still arrive:
 *   - the homework list and the student's submission list are always asked from the server first
 *     (the saved copy is only used when the server cannot be reached);
 *   - a marked result is re-downloaded when the teacher releases a newer version of it, which the
 *     submission list and the result notification both tell us about;
 *   - files and diagrams are stored by their checksum, so a replaced file is a new file.
 *
 * Everything is stored per account. If the browser cannot store it, the app simply uses the network.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'tm-office-cache', STORE = 'kv';
  var dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('no indexedDB'));
      var req = global.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onsuccess = function () { var db = req.result; db.onversionchange = function () { db.close(); dbPromise = null; }; resolve(db); };
      req.onerror = function () { reject(req.error); };
      req.onblocked = function () { reject(new Error('blocked')); };
    }).catch(function (e) { dbPromise = null; throw e; });
    return dbPromise;
  }
  // Storage trouble is never an error for the caller: a failed read is "not saved", a failed write is ignored.
  function run(mode, work) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode), req = work(tx.objectStore(STORE));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = tx.onabort = function () { reject(tx.error); };
      });
    }).catch(function () { return undefined; });
  }
  var read = function (key) { return run('readonly', function (s) { return s.get(key); }); };
  var write = function (key, value) { return run('readwrite', function (s) { return s.put(value, key); }); };
  var drop = function (key) { return run('readwrite', function (s) { return s.delete(key); }); };

  // "The server could not be reached", as opposed to "the server said no".
  function unreachable(e) {
    if (global.navigator && global.navigator.onLine === false) return true;
    var status = Number(e && e.status) || 0;
    return !!e && (e.code === 'network' || e.code === 'timeout' || status === 429 || status >= 500);
  }
  var copy = function (v) { return v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)); };

  function wrap(services) {
    if (!services || !services.auth || !services.data || !services.submissions) return services;
    var data = services.data, subs = services.submissions, notes = services.notifications;
    var memory = { scope: '', seen: {}, versions: {}, unread: null };

    function scope() {
      var id = null;
      try { id = services.auth.currentIdentity(); } catch (e) { id = null; }
      var s = id && id.uid ? [id.uid, id.schoolId, id.studentId, id.classId].join('|') + '|' : '';
      if (s !== memory.scope) memory = { scope: s, seen: {}, versions: {}, unread: null };
      return s;
    }
    // Ask the server; save what it says; fall back to the saved copy only when it cannot be reached.
    function networkFirst(key, fetch, after) {
      var s = scope();
      return Promise.resolve().then(fetch).then(function (value) {
        if (s) { write(s + key, copy(value)); if (after) after(value, s); }
        return value;
      }, function (error) {
        if (!s || !unreachable(error)) throw error;
        return read(s + key).then(function (saved) {
          if (saved === undefined) throw error;
          if (after) after(saved, s);
          return saved;
        });
      });
    }
    // Saved files never change under the same key, so the saved copy is used first.
    function savedFirst(key, fetch) {
      var s = scope();
      if (!s || !key) return Promise.resolve().then(fetch);
      return read(s + key).then(function (saved) {
        if (saved !== undefined) return saved;
        return Promise.resolve().then(fetch).then(function (value) { write(s + key, value); return value; });
      });
    }

    var cachedData = Object.assign({}, data);
    cachedData.listAssignments = function (args) {
      return networkFirst('list:' + ((args && args.cursor) || ''), function () { return data.listAssignments(args); }, function (page, s) {
        ((page && page.items) || []).forEach(function (a) {
          if (!a || !a.id) return;
          memory.seen[a.id] = copy(a);
          write(s + 'assignment:' + a.id, copy(a));
        });
      });
    };
    var upgrade = function (a) {
      var fn = global.TMOfficeHomework && global.TMOfficeHomework.upgrade && global.TMOfficeHomework.upgrade.assignment;
      return fn ? fn(a) : a;
    };
    // Opening an assignment always asks the server, so edits and closures show; the saved copy is for offline.
    cachedData.getAssignment = function (id) {
      return networkFirst('assignment:' + id, function () { return data.getAssignment(id); }, function (a) {
        memory.seen[id] = copy(a);
      }).then(upgrade);
    };
    function metaOf(assignmentId, resourceId) {
      // The assignment just opened already says which file is wanted; no need to read it again for that.
      scope();
      var known = memory.seen[assignmentId], meta = known && known.resources && known.resources[resourceId];
      if (meta) return Promise.resolve(meta);
      return cachedData.getAssignment(assignmentId).then(function (a) { return a && a.resources && a.resources[resourceId]; }, function () { return null; });
    }
    if (typeof data.getResource === 'function') {
      cachedData.getResource = function (assignmentId, resourceId) {
        return metaOf(assignmentId, resourceId).then(function (meta) {
          return savedFirst(meta && meta.sha256 ? 'file:' + meta.sha256 : '', function () { return data.getResource(assignmentId, resourceId); });
        });
      };
    }
    if (typeof data.getDiagram === 'function') {
      cachedData.getDiagram = function (assignmentId, resourceId) {
        return metaOf(assignmentId, resourceId).then(function (meta) {
          return savedFirst(meta && meta.sha256 ? 'diagram:' + meta.sha256 : '', function () { return data.getDiagram(assignmentId, resourceId); });
        });
      };
    }

    var cachedSubs = Object.assign({}, subs);
    cachedSubs.listMine = function () {
      return networkFirst('submissions', function () { return subs.listMine(); }, function (list) {
        (list || []).forEach(function (x) {
          if (x && x.assignmentId && x.feedbackReleased) memory.versions[x.assignmentId] = Number(x.releasedVersion) || 0;
        });
      });
    };
    if (typeof subs.getResult === 'function') {
      cachedSubs.getResult = function (assignmentId) {
        var s = scope();
        if (!s) return subs.getResult(assignmentId);
        var key = s + 'result:' + assignmentId;
        return read(key).then(function (saved) {
          var newest = memory.versions[assignmentId];
          if (saved && newest !== undefined && Number(saved.version) >= newest && !saved._stale) return saved;
          return Promise.resolve(subs.getResult(assignmentId)).then(function (result) {
            write(key, copy(result));
            memory.versions[assignmentId] = Number(result && result.version) || 0;
            return result;
          }, function (error) {
            if (saved && unreachable(error)) return saved;
            if (error && error.code === 'not_found') drop(key);
            throw error;
          });
        });
      };
    }
    // Handwritten photos the student handed in, as { photoId: Blob }. A photo never changes under its id.
    cachedSubs.getAnswerPhotos = function (assignmentId, photoIds) {
      var s = scope(), found = {}, missing = [];
      return Promise.all((photoIds || []).map(function (id) {
        return (s ? read(s + 'photo:' + id) : Promise.resolve(undefined)).then(function (blob) { if (blob) found[id] = blob; else missing.push(id); });
      })).then(function () {
        if (!missing.length || typeof subs.getAnswerPhotoUrls !== 'function') return found;
        return subs.getAnswerPhotoUrls(assignmentId, missing).then(function (response) {
          return Promise.all(missing.map(function (id) {
            var item = response && response.urls && response.urls[id];
            if (!item) return null;
            return global.fetch(item.url, { credentials: 'omit', referrerPolicy: 'no-referrer' }).then(function (r) {
              if (!r.ok) throw new Error('photo');
              return r.blob();
            }).then(function (blob) { found[id] = blob; if (s) write(s + 'photo:' + id, blob); }).catch(function () { found[id] = item.url; });
          }));
        }).then(function () { return found; }, function () { return found; });
      });
    };
    // Called when homework is handed in: the photo is already on this device, so keep it for the marked view.
    cachedSubs.keepPhoto = function (photoId, blob) {
      var s = scope();
      return s && blob ? write(s + 'photo:' + photoId, blob) : Promise.resolve();
    };

    var cachedNotes = notes;
    if (notes) {
      cachedNotes = Object.assign({}, notes);
      if (typeof notes.unreadCount === 'function') {
        cachedNotes.unreadCount = function () {
          return Promise.resolve(notes.unreadCount()).then(function (n) {
            scope();
            var more = memory.unread !== null && Number(n) !== memory.unread && Number(n) > 0;
            memory.unread = Number(n) || 0;
            // Something new arrived: find out which results have a newer version.
            if (more) cachedSubs.listMine().catch(function () {});
            return n;
          });
        };
      }
      // Keep the count in step with what is marked read here, so the next new notification is noticed.
      if (typeof notes.markRead === 'function') {
        cachedNotes.markRead = function (id) {
          return Promise.resolve(notes.markRead(id)).then(function (r) { if (memory.unread) memory.unread -= 1; return r; });
        };
      }
      if (typeof notes.markAllRead === 'function') {
        cachedNotes.markAllRead = function () {
          return Promise.resolve(notes.markAllRead()).then(function (r) { if (memory.unread !== null) memory.unread = 0; return r; });
        };
      }
      if (typeof notes.list === 'function') {
        cachedNotes.list = function () {
          return networkFirst('notifications', function () { return notes.list(); }).then(function (r) {
            var s = scope();
            var checks = ((r && r.notifications) || []).filter(function (n) { return n && n.assignmentId && /result|correct|marked/.test(String(n.type || '')); }).map(function (n) {
              var key = s + 'result:' + n.assignmentId;
              return read(key).then(function (saved) {
                if (saved && Date.parse(n.createdAt) - Date.parse(saved.releasedAt) > 2000) { saved._stale = true; return write(key, saved); }
                return null;
              });
            });
            return Promise.all(checks).then(function () { return r; });
          });
        };
      }
    }

    return Object.assign({}, services, { data: cachedData, submissions: cachedSubs, notifications: cachedNotes });
  }

  global.TMOfflineCache = Object.freeze({ wrap: wrap });
})(window);
