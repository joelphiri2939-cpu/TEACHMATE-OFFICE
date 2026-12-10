/*
 * TeachMate Office — student homework integration
 *
 * Uses the already initialized default Firebase app from index.html.
 * Both TeachMate and Office call the same Render homework service.
 * No R2 secrets are present in this browser file.
 */
import { getApp } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js';
import {
  getAuth, signInWithCustomToken, onAuthStateChanged, signOut
} from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';

(function (global) {
  'use strict';

  const RENDER_URL = 'https://teachmate-homework.onrender.com';
  const auth = getAuth(getApp());
  let identityCache = null;
  let mounted = null;
  let signingIn = false;
  let suppressAuthUid = null;
  let opened = false;

  function makeError(data, status) {
    const error = new Error(data && data.error || 'The homework service could not complete the request.');
    error.code = data && data.code || (status === 401 ? 'auth' : status === 403 ? 'forbidden' : 'server');
    error.status = status;
    return error;
  }

  async function readIdentity(user) {
    if (!user) return null;
    const token = await user.getIdTokenResult();
    const c = token.claims || {};
    if (c.role !== 'student' || !c.schoolId || !c.studentId || !c.classId) return null;
    return {
      uid: user.uid,
      role: 'student',
      schoolId: String(c.schoolId),
      studentId: String(c.studentId),
      classId: String(c.classId),
      name: String(c.name || 'Student'),
      className: String(c.className || c.classId),
      schoolName: String(c.schoolName || '')
    };
  }

  async function api(path, options) {
    options = options || {};
    const user = auth.currentUser;
    if (!user) throw makeError({ code: 'auth', error: 'Please sign in again.' }, 401);

    async function send(forceRefresh) {
      const token = await user.getIdToken(!!forceRefresh);
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
      const init = { method: options.method || 'GET', headers, credentials: 'omit', cache: 'no-store' };
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
      }
      return fetch(RENDER_URL + path, init);
    }

    let response;
    try {
      response = await send(false);
      if (response.status === 401) response = await send(true);
    } catch (cause) {
      const error = makeError({ code: 'network', error: 'Could not reach the shared homework service.' });
      error.cause = cause;
      throw error;
    }
    let data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) throw makeError(data, response.status);
    return data;
  }

  const authService = {
    currentIdentity: function () { return identityCache; },
    onChange: function (callback) {
      return onAuthStateChanged(auth, async function (user) {
        try { identityCache = await readIdentity(user); }
        catch (_) { identityCache = null; }
        if (signingIn || (user && user.uid === suppressAuthUid)) {
          if (user && user.uid === suppressAuthUid) suppressAuthUid = null;
          return;
        }
        callback(identityCache);
      });
    },
    refresh: async function () {
      if (!auth.currentUser) throw makeError({ code: 'auth' }, 401);
      await auth.currentUser.getIdToken(true);
      identityCache = await readIdentity(auth.currentUser);
    },
    signIn: async function (credentials) {
      const response = await fetch(RENDER_URL + '/homework/student-auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'omit',
        cache: 'no-store',
        body: JSON.stringify(credentials)
      });
      let data = {};
      try { data = await response.json(); } catch (_) {}
      if (!response.ok || !data.customToken) throw makeError(data, response.status);
      signingIn = true;
      try {
        const result = await signInWithCustomToken(auth, data.customToken);
        identityCache = await readIdentity(result.user);
        suppressAuthUid = result.user.uid;
        if (!identityCache) throw makeError({ code: 'forbidden', error: 'The student account could not be verified.' }, 403);
        return identityCache;
      } finally {
        signingIn = false;
      }
    },
    signOut: async function () {
      identityCache = null;
      await signOut(auth);
    }
  };

  const services = {
    auth: authService,
    firebaseAuth: auth,
    data: {
      listAssignments: async function (args) {
        const params = new URLSearchParams({ limit: String(args && args.limit || 20) });
        if (args && args.cursor) params.set('cursor', args.cursor);
        return api('/homework/assignments?' + params.toString());
      },
      getAssignment: async function (id) {
        const result = await api('/homework/assignments/' + encodeURIComponent(id));
        return result.assignment;
      },
      // homework.js replaces these with its authenticated Render/R2 bridge at mount.
      getResource: function () { return Promise.reject(makeError({ code: 'not_ready' })); },
      getDiagram: function () { return Promise.reject(makeError({ code: 'not_ready' })); }
    },
    submissions: {
      listMine: async function () {
        const result = await api('/homework/submissions');
        return result.submissions || [];
      },
      loadDraft: async function (assignmentId) {
        const result = await api('/homework/drafts/' + encodeURIComponent(assignmentId));
        return result.draft;
      },
      saveDraft: function (assignmentId, draft) {
        return api('/homework/drafts/' + encodeURIComponent(assignmentId), { method: 'PUT', body: draft });
      },
      // The Render bridge in homework.js replaces this with POST /homework/submissions.
      submit: function () { return Promise.reject(makeError({ code: 'not_ready', error: 'Submission service is not connected.' })); },
      getSubmission: async function (assignmentId, submissionId) {
        const result = await api('/homework/submissions/' + encodeURIComponent(assignmentId) + '/' + encodeURIComponent(submissionId));
        return result.submission;
      }
    }
  };

  async function open(user) {
    opened = true;
    const choose = document.getElementById('view-choose');
    const authView = document.getElementById('view-auth');
    const studentView = document.getElementById('view-student-homework');
    if (choose) choose.hidden = true;
    if (authView) authView.hidden = true;
    if (studentView) studentView.hidden = false;

    if (mounted || (global.TMHomework && global.TMHomework.isMounted())) return mounted;
    if (!global.TMHomework) throw new Error('Student homework module did not load. Refresh the page.');

    if (user) identityCache = await readIdentity(user);
    mounted = await global.TMHomework.mount({
      container: 'student-homework-root',
      services: services,
      identity: identityCache,
      render: {
        backendUrl: RENDER_URL,
        auth: auth,
        enableSubmissionEndpoint: true
      }
    });
    return mounted;
  }

  const button = document.getElementById('student-homework-btn');
  if (button) button.addEventListener('click', function () {
    open(auth.currentUser).catch(function (error) {
      const notice = document.getElementById('notice');
      if (notice) {
        notice.className = 'notice err';
        notice.textContent = error.message || 'Student homework could not be opened.';
        notice.hidden = false;
      }
    });
  });

  global.TMOfficeHomework = Object.freeze({
    open: open,
    isOpen: function () { return opened; },
    renderUrl: RENDER_URL
  });
  global.dispatchEvent(new Event('tm-office-homework-ready'));
})(window);
