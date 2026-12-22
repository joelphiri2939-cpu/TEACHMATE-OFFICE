/* Opens the same student homework screens that school students use, inside one independent class. */
export function createHomework(ctx) {
  const { el } = ctx;
  let mounted = null;

  async function close() { if (mounted) { const m = mounted; mounted = null; try { m.unmount(); } catch (_) { /* already gone */ } } }

  function render({ membership, cls }) {
    const user = ctx.auth.currentUser;
    if (!user) { ctx.go('auth'); return; }
    if (!window.TMHomework) { ctx.show(el('section', { class: 'ind-card' }, el('p', { text: 'The homework screens did not load. Refresh the page.' }))); return; }
    const identity = Object.freeze({
      uid: user.uid, role: 'student', schoolId: membership.workspaceId, studentId: user.uid, officialStudentId: user.uid, studentRecordId: user.uid,
      classId: cls.name, className: cls.name, name: ctx.state.name || user.displayName || 'Student', schoolName: membership.teacherName, authenticated: true
    });
    const headers = () => ({ 'X-TM-Workspace': membership.workspaceId, 'X-TM-Class': cls.id });
    const call = async (path, o = {}) => ctx.api(path, { method: o.method || 'GET', body: o.body, headers: headers() });
    const up = (window.TMOfficeHomework && window.TMOfficeHomework.upgrade) || {};
    const fix = (fn, v) => (typeof fn === 'function' ? fn(v) : v);
    const services = {
      auth: {
        currentIdentity: () => identity, onChange: () => () => {}, refresh: async () => identity,
        signOut: async () => { await close(); ctx.go('dashboard'); }
      },
      firebaseAuth: ctx.auth,
      data: {
        listAssignments: async args => {
          const p = new URLSearchParams({ limit: String((args && args.limit) || 20) }); if (args && args.cursor) p.set('cursor', args.cursor);
          return call('/homework/assignments?' + p.toString());
        },
        getAssignment: async id => fix(up.assignment, (await call('/homework/assignments/' + encodeURIComponent(id))).assignment)
      },
      submissions: {
        listMine: async () => (await call('/homework/submissions')).submissions || [],
        loadDraft: async id => fix(up.draft, (await call('/homework/drafts/' + encodeURIComponent(id))).draft),
        saveDraft: (id, draft) => call('/homework/drafts/' + encodeURIComponent(id), { method: 'PUT', body: Object.assign({}, draft, { assignmentId: id }) }),
        submit: (id, payload) => call('/homework/submissions', { method: 'POST', body: Object.assign({}, payload, { assignmentId: id }) }),
        getResult: async id => fix(up.result, (await call('/homework/results/' + encodeURIComponent(id))).result),
        getSubmission: async (id, sid) => (await call('/homework/submissions/' + encodeURIComponent(id) + '/' + encodeURIComponent(sid))).submission
      },
      notifications: {
        unreadCount: async () => (await call('/homework/notifications/unread-count')).unreadCount || 0,
        list: async () => call('/homework/notifications?limit=20'),
        markRead: id => call('/homework/notifications/' + encodeURIComponent(id) + '/read', { method: 'POST', body: {} }),
        markAllRead: () => call('/homework/notifications/read-all', { method: 'POST', body: {} })
      }
    };
    const host = el('div', { id: 'independent-homework-root', class: 'ind-hw' });
    ctx.show(el('div', { class: 'ind-stack' },
      el('div', { class: 'ind-hw-bar' }, el('button', { type: 'button', class: 'ind-link', text: '← My classes', on: { click: async () => { await close(); ctx.go('dashboard'); } } }),
        el('span', { class: 'ind-muted', text: membership.teacherName + ' · ' + cls.name })),
      host));
    window.TMHomework.mount({
      container: host, services, identity,
      render: { backendUrl: ctx.backend, auth: ctx.auth, getHeaders: headers, enableSubmissionEndpoint: true }
    }).then(m => { mounted = m; }).catch(e => { host.replaceChildren(el('p', { class: 'ind-error', text: 'Homework could not open: ' + e.message })); });
  }
  return { render, close };
}
