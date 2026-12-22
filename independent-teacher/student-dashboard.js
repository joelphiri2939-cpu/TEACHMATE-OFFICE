/* The student's own page: the teachers and classes they belong to. */
const LABEL = { active: 'In class', pending: 'Waiting for approval', rejected: 'Not approved', revoked: 'Removed' };

export function createDashboard(ctx) {
  const { el } = ctx;

  async function load() {
    if (ctx.state.memberships) return ctx.state.memberships;
    const r = await ctx.api('/independent/student/memberships');
    ctx.state.memberships = r.memberships || [];
    return ctx.state.memberships;
  }

  function render() {
    ctx.show(el('p', { class: 'ind-lead', text: 'Loading…' }));
    load().then(paint).catch(e => ctx.show(el('section', { class: 'ind-card' }, el('h2', { text: 'Could not load your classes' }), el('p', { text: e.message }),
      ctx.busy('Try again', () => { ctx.state.memberships = null; render(); }, 'primary'), el('button', { type: 'button', class: 'ind-link', text: 'Sign out', on: { click: () => ctx.backToChooser() } }))));
  }

  function paint(memberships) {
    const mine = memberships.filter(m => m.classes.some(c => c.status === 'active' || c.status === 'pending'));
    const out = el('div', { class: 'ind-stack' },
      el('section', { class: 'ind-card ind-top' },
        el('div', null, el('p', { class: 'ind-eyebrow', text: 'Independent teachers' }), el('h2', { text: 'My classes' })),
        el('button', { type: 'button', class: 'ind-link', text: 'Sign out', on: { click: () => ctx.backToChooser() } })),
      el('button', { type: 'button', class: 'ind-btn ind-btn-primary', text: '+ Join a teacher', on: { click: () => ctx.go('join') } }));
    if (!mine.length) out.appendChild(el('section', { class: 'ind-card ind-empty' }, el('strong', { text: 'You are not in any class yet' }), el('p', { text: 'Ask your teacher for their joining code, then tap “Join a teacher”.' })));
    memberships.forEach(m => {
      const rows = m.classes.filter(c => c.status !== 'revoked');
      if (!rows.length) return;
      out.appendChild(el('section', { class: 'ind-card' },
        el('h3', { text: m.teacherName }), el('p', { class: 'ind-muted', text: (m.subjects || []).join(', ') }),
        rows.map(c => el('div', { class: 'ind-class-row' },
          el('div', null, el('strong', { text: c.name }), el('span', { class: 'ind-pill ind-pill-' + c.status, text: LABEL[c.status] || c.status })),
          el('div', { class: 'ind-row' },
            c.status === 'active' ? el('button', { type: 'button', class: 'ind-btn ind-btn-primary', text: 'Open homework', on: { click: () => ctx.go('homework', { membership: m, cls: c }) } }) : null,
            (c.status === 'active' || c.status === 'pending') ? ctx.busy('Leave', async () => {
              if (!window.confirm(c.status === 'pending' ? 'Cancel your request to join ' + c.name + '?' : 'Leave ' + c.name + '? You will lose access to its homework.')) return;
              await ctx.api('/independent/student/leave', { method: 'POST', body: { workspaceId: m.workspaceId, classId: c.id } });
              ctx.state.memberships = null; render();
            }) : null)))));
    });
    ctx.show(out);
  }
  return { render };
}
