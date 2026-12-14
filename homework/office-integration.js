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

  function upgradeLegacyAssignment(assignment) {
    const math = global.TMMath;
    if (!assignment || !math || typeof math.toStructured !== 'function') return assignment;
    if (!assignment.titleContent) assignment.titleContent = math.toStructured(assignment.title || '');
    if (!assignment.topicContent) assignment.topicContent = math.toStructured(assignment.topic || '');
    if (!assignment.learningObjectivesContent) assignment.learningObjectivesContent = math.toStructured(assignment.learningObjectives || '');
    if (!assignment.instructionsContent) assignment.instructionsContent = math.toStructured(assignment.instructions || '');
    if (!assignment.assessmentInstructionsContent) assignment.assessmentInstructionsContent = math.toStructured(assignment.assessmentInstructions || '');
    if (!assignment.lateNoteContent) assignment.lateNoteContent = math.toStructured(assignment.lateNote || '');
    (assignment.questions || []).forEach(question => {
      if (!question.promptContent) question.promptContent = math.toStructured(question.prompt || '');
      if (!question.instructionsContent) question.instructionsContent = math.toStructured(question.instructions || '');
      ['options', 'left', 'right', 'items'].forEach(key => { if (Array.isArray(question[key]) && !question[key + 'Content']) question[key + 'Content'] = question[key].map(value => math.toStructured(value)); });
      if (question.unit && !question.unitContent) question.unitContent = math.toStructured(question.unit);
      if (Array.isArray(question.parts)) question.parts.forEach(part => { if (!part.labelContent) part.labelContent = math.toStructured(part.label || ''); if (!part.unitContent) part.unitContent = math.toStructured(part.unit || ''); });
    });
    assignment.contentVersion = 1;
    return assignment;
  }
  function upgradeLegacyDraft(draft) {
    const math = global.TMMath;
    if (!draft || !math || typeof math.toStructured !== 'function') return draft;
    draft.answerContent = draft.answerContent || {};
    Object.keys(draft.answers || {}).forEach(key => {
      const value = draft.answers[key];
      const text = typeof value === 'string' ? value : value && typeof value.text === 'string' ? value.text : '';
      if (text && !draft.answerContent[key]) draft.answerContent[key] = math.toStructured(text);
    });
    return draft;
  }
  function upgradeLegacyResult(result) {
    const math = global.TMMath;
    if (!result || !math || typeof math.toStructured !== 'function') return result;
    if (!result.overallFeedbackContent) result.overallFeedbackContent = math.toStructured(result.overallFeedback || '');
    (result.questions || []).forEach(question => {
      if (!question.promptContent) question.promptContent = math.toStructured(question.prompt || '');
      if (!question.answerContent) question.answerContent = math.toStructured(question.answerText || '');
      if (!question.feedbackContent) question.feedbackContent = math.toStructured(question.feedback || '');
      if (question.modelAnswer && !question.modelAnswerContent) question.modelAnswerContent = math.toStructured(question.modelAnswer);
    });
    return result;
  }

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
        return upgradeLegacyAssignment(result.assignment);
      },
      getResource: async (assignmentId, resourceId) => {
        const assignment = await services.data.getAssignment(assignmentId);
        const meta = assignment.resources && assignment.resources[resourceId];
        if (!meta) throw makeError({ code: 'not_found', error: 'This file is not part of the assignment.' }, 404);
        const signed = await api('/homework/resources/sign', { method: 'POST', body: { assignmentId, resourceIds: [resourceId] } });
        const target = signed.urls && signed.urls[resourceId];
        if (!target || !target.url) throw makeError({ code: 'invalid_response', error: 'The file service did not provide a download address.' }, 502);
        let response;
        try { response = await fetch(target.url, { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }); }
        catch (cause) { const error = makeError({ code: 'network', error: 'The file could not be downloaded. Check your connection.' }); error.cause = cause; throw error; }
        if (!response.ok) throw makeError({ code: response.status === 404 ? 'not_found' : 'storage', error: 'The file store could not return this file.' }, response.status);
        const blob = await response.blob();
        if (Number.isFinite(Number(meta.size)) && blob.size !== Number(meta.size)) throw makeError({ code: 'corrupt', error: 'The downloaded file is incomplete. Try again.' }, 502);
        if (meta.sha256 && global.crypto && global.crypto.subtle) {
          const digest = await global.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
          const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
          if (hash !== meta.sha256) throw makeError({ code: 'corrupt', error: 'The downloaded file failed its integrity check. Try again.' }, 502);
        }
        return blob;
      },
      getDiagram: async (assignmentId, resourceId) => {
        const assignment = await services.data.getAssignment(assignmentId);
        const meta = assignment.resources && assignment.resources[resourceId];
        if (!meta || meta.kind !== 'diagram-package') throw makeError({ code: 'not_found', error: 'This diagram is not part of the assignment.' }, 404);
        const packageBlob = await services.data.getResource(assignmentId, resourceId);
        let pkg;
        try { pkg = JSON.parse(await packageBlob.text()); } catch (_) { throw makeError({ code: 'corrupt', error: 'The diagram description is damaged.' }, 502); }
        if (!pkg || pkg.schema !== 'teachmate.diagram-package' || !pkg.image || !pkg.diagram || !pkg.image.resourceId) throw makeError({ code: 'corrupt', error: 'The diagram description is incomplete.' }, 502);
        if (Number(pkg.version) > 1) throw makeError({ code: 'unsupported_version', error: 'This diagram was created with a newer version of TeachMate.' }, 409);
        const imageBlob = await services.data.getResource(assignmentId, pkg.image.resourceId);
        if (Number.isFinite(Number(pkg.image.size)) && imageBlob.size !== Number(pkg.image.size)) throw makeError({ code: 'corrupt', error: 'The diagram image is incomplete.' }, 502);
        const editor = global.TeachMateDiagramEditor;
        const diagram = editor && typeof editor.normalize === 'function'
          ? editor.normalize(Object.assign({}, pkg.diagram, { imageId: pkg.image.resourceId }))
          : Object.assign({}, pkg.diagram, { imageId: pkg.image.resourceId });
        return { package: pkg, imageBlob, diagram, redacted: !!pkg.redacted };
      }
    },
    submissions: {
      listMine: async () => {
        const result = await api('/homework/submissions');
        return result.submissions || [];
      },
      loadDraft: async assignmentId => {
        const result = await api('/homework/drafts/' + encodeURIComponent(assignmentId));
        return upgradeLegacyDraft(result.draft);
      },
      saveDraft: (assignmentId, draft) =>
        api('/homework/drafts/' + encodeURIComponent(assignmentId), { method: 'PUT', body: Object.assign({}, draft, { assignmentId }) }),
      submit: (assignmentId, payload) =>
        api('/homework/submissions', { method: 'POST', body: Object.assign({}, payload, { assignmentId }) }),
      // The released result only. The server never returns unreleased marks to a student.
      getResult: async assignmentId => {
        const result = await api('/homework/results/' + encodeURIComponent(assignmentId));
        return upgradeLegacyResult(result.result);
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