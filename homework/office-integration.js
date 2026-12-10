/*
 * TeachMate Office — student homework integration.
 * Identity/session handling is delegated to homework-identity.js.
 */
import { createHomeworkIdentity } from './homework-identity.js';

(function (global) {
  'use strict';

  const RENDER_URL = 'https://teachmate-homework.onrender.com';
  const identityManager = createHomeworkIdentity({ renderUrl: RENDER_URL });
  const auth = identityManager.auth;
  let mounted = null;
  let opened = false;

  function makeError(data, status) {
    const error = new Error(data && data.error || 'The homework service could not complete the request.');
    error.code = data && data.code || (status === 401 ? 'auth' : status === 403 ? 'forbidden' : 'server');
    error.status = status;
    return error;
  }

  async function api(path, options) {
    options = options || {};
    const token = await identityManager.getIdToken(false);
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    const init = { method: options.method || 'GET', headers, credentials: 'omit', cache: 'no-store' };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await fetch(RENDER_URL + path, init);
      if (response.status === 401) {
        headers.Authorization = 'Bearer ' + await identityManager.getIdToken(true);
        response = await fetch(RENDER_URL + path, init);
      }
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
    currentIdentity: () => identityManager.getIdentity(),
    onChange: callback => {
      let active = true;
      identityManager.initialize().then(() => {
        if (active) callback(identityManager.getIdentity());
      }).catch(() => {
        if (active) callback(null);
      });
      const unsubscribe = identityManager.onIdentityChanged(value => {
        if (active) callback(value);
      }, false);
      return () => { active = false; unsubscribe(); };
    },
    refresh: async () => identityManager.refresh(),
    signIn: credentials => identityManager.signIn(credentials),
    verifySchoolCode: code => identityManager.verifySchoolCode(code),
    verifyStudentId: (code, id) => identityManager.verifyStudentId(code, id),
    activateAccount: data => identityManager.activateAccount(data),
    signOut: () => identityManager.signOut()
  };

  const services = {
    auth: authService,
    firebaseAuth: auth,
    identity: identityManager,
    data: {
      listAssignments: async args => {
        const params = new URLSearchParams({ limit: String(args && args.limit || 20) });
        if (args && args.cursor) params.set('cursor', args.cursor);
        return api('/homework/assignments?' + params.toString());
      },
      getAssignment: async id => {
        const result = await api('/homework/assignments/' + encodeURIComponent(id));
        return result.assignment;
      },
      getResource: () => Promise.reject(makeError({ code: 'not_ready' })),
      getDiagram: () => Promise.reject(makeError({ code: 'not_ready' }))
    },
    submissions: {
      listMine: async () => {
        const result = await api('/homework/submissions');
        return result.submissions || [];
      },
      loadDraft: async assignmentId => {
        const result = await api('/homework/drafts/' + encodeURIComponent(assignmentId));
        return result.draft;
      },
      saveDraft: (assignmentId, draft) =>
        api('/homework/drafts/' + encodeURIComponent(assignmentId), { method: 'PUT', body: draft }),
      submit: () => Promise.reject(makeError({ code: 'not_ready', error: 'Submission service is not connected.' })),
      getSubmission: async (assignmentId, submissionId) => {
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

    if (user && auth.currentUser && user.uid !== auth.currentUser.uid) {
      throw makeError({ code: 'account_changed', error: 'The signed-in account changed. Reopen student homework.' }, 409);
    }
    await identityManager.initialize();
    mounted = await global.TMHomework.mount({
      container: 'student-homework-root',
      services,
      identity: identityManager.getIdentity(),
      render: {
        backendUrl: RENDER_URL,
        auth,
        enableSubmissionEndpoint: true
      }
    });
    return mounted;
  }

  const button = document.getElementById('student-homework-btn');
  if (button) button.addEventListener('click', () => {
    open(auth.currentUser).catch(error => {
      const notice = document.getElementById('notice');
      if (notice) {
        notice.className = 'notice err';
        notice.textContent = error.message || 'Student homework could not be opened.';
        notice.hidden = false;
      }
    });
  });

  global.TMOfficeHomework = Object.freeze({
    open,
    isOpen: () => opened,
    renderUrl: RENDER_URL,
    identity: identityManager
  });
  global.dispatchEvent(new Event('tm-office-homework-ready'));
})(window);
