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
    registerAccount: data => identityManager.registerAccount(data),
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
      // The released result only. The server never returns unreleased marks to a student.
      getResult: async assignmentId => {
        const result = await api('/homework/results/' + encodeURIComponent(assignmentId));
        return result.result;
      },
      getSubmission: async (assignmentId, submissionId) => {
        const result = await api('/homework/submissions/' + encodeURIComponent(assignmentId) + '/' + encodeURIComponent(submissionId));
        return result.submission;
      }
    }
  };

  // Handwritten answers: a photo is checked, signed, uploaded straight to private storage, then verified by the server.
  services.photos = {
    sign: (assignmentId, photos) => api('/homework/answer-photos/sign', { method: 'POST', body: { assignmentId, photos } }),
    put: async (upload, blob) => {
      const response = await fetch(upload.url, { method: upload.method || 'PUT', headers: upload.headers || {}, body: blob });
      if (!response.ok) { const e = new Error('The photo could not be uploaded.'); e.code = 'network'; throw e; }
    },
    verify: (assignmentId, photoIds) => api('/homework/answer-photos/verify', { method: 'POST', body: { assignmentId, photoIds } }),
    urls: async (assignmentId, photoIds) => (await api('/homework/answer-photos/urls', { method: 'POST', body: { assignmentId, photoIds } })).urls,
    remove: (assignmentId, photoId) => api('/homework/answer-photos/remove', { method: 'POST', body: { assignmentId, photoId } })
  };

  services.notifications = {
    unreadCount: async () => (await api('/homework/notifications/unread-count')).unreadCount || 0,
    list: async () => api('/homework/notifications?limit=20'),
    markRead: id => api('/homework/notifications/' + encodeURIComponent(id) + '/read', { method: 'POST', body: {} }),
    markAllRead: () => api('/homework/notifications/read-all', { method: 'POST', body: {} })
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
    registerDiagramViewer();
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

  // Register the learner diagram viewer before mounting the homework controller.
  // The viewer uses the same renderer as the teacher app and retrieves files
  // through the authenticated Render client (which signs short-lived R2 URLs).
  function registerDiagramViewer() {
    if (!global.TMHomework || typeof global.TMHomework.register !== 'function') return false;
    global.TMHomework.register('diagram', function (context) {
      const host = document.createElement('div');
      host.className = 'tmhw-diagram-viewer';
      host.setAttribute('aria-live', 'polite');
      host.textContent = 'Loading diagram…';

      const data = context && context.data;
      const assignment = context && context.assignment;
      const resourceId = context && context.resourceId;
      const editor = global.TeachMateDiagramEditor;

      if (!data || typeof data.getDiagram !== 'function' || !assignment || !resourceId) {
        host.className += ' tmhw-notice tmhw-notice-error';
        host.textContent = 'The diagram could not be loaded because its reference is incomplete.';
        return host;
      }
      if (!editor || typeof editor.renderFlattened !== 'function') {
        host.className += ' tmhw-notice tmhw-notice-error';
        host.textContent = 'The diagram renderer is unavailable. Refresh TeachMate Office and try again.';
        return host;
      }

      Promise.resolve()
        .then(function () { return data.getDiagram(assignment.id, resourceId); })
        .then(function (result) {
          if (!result || !result.imageBlob || !result.diagram) {
            throw new Error('The diagram package is incomplete.');
          }
          return editor.renderFlattened(result.imageBlob, result.diagram, 1600);
        })
        .then(function (imageBlob) {
          if (!imageBlob) throw new Error('The diagram image could not be prepared.');
          const imageUrl = URL.createObjectURL(imageBlob);
          const img = document.createElement('img');
          img.className = 'tmhw-diagram-image';
          img.alt = 'Question diagram';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.style.display = 'block';
          img.style.width = '100%';
          img.style.height = 'auto';
          img.style.maxWidth = '100%';
          img.onload = function () { host.classList.add('is-loaded'); };
          img.onerror = function () {
            URL.revokeObjectURL(imageUrl);
            host.className += ' tmhw-notice tmhw-notice-error';
            host.textContent = 'The downloaded diagram could not be displayed.';
          };
          img.src = imageUrl;
          host.replaceChildren(img);
          // Keep the object URL alive while the image is displayed; release it
          // when the viewer is removed from the document.
          if (typeof MutationObserver === 'function') {
            const observer = new MutationObserver(function () {
              if (!host.isConnected) {
                URL.revokeObjectURL(imageUrl);
                observer.disconnect();
              }
            });
            observer.observe(document.documentElement, { childList: true, subtree: true });
          }
        })
        .catch(function (error) {
          console.error('[TeachMate Office] Diagram load failed:', error);
          host.className += ' tmhw-notice tmhw-notice-error';
          host.textContent = 'The diagram could not be loaded. Please refresh and try again.';
        });

      return host;
    });
    return true;
  }

  registerDiagramViewer();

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