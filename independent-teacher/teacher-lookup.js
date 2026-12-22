/* Enter a joining code, check the teacher shown, pick a class, and ask to join. */
export function createLookup(ctx) {
  const { el } = ctx;

  function render() {
    const msg = el('p', { class: 'ind-error', role: 'alert' });
    const code = el('input', { type: 'text', maxlength: '24', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', placeholder: 'e.g. JOEL-MATH26', class: 'ind-code-input' });
    code.addEventListener('input', () => { code.value = code.value.toUpperCase(); });
    const find = ctx.busy('Find my teacher', async () => {
      msg.textContent = '';
      try { const r = await ctx.api('/independent/join/lookup', { method: 'POST', body: { code: code.value } }); confirm(code.value, r); }
      catch (e) { msg.textContent = e.message; }
    }, 'primary');
    ctx.show(el('section', { class: 'ind-card' },
      el('button', { type: 'button', class: 'ind-link', text: '← My teachers', on: { click: () => ctx.go('dashboard') } }),
      el('h2', { text: 'Join an independent teacher' }),
      el('p', { class: 'ind-lead', text: 'Type the joining code your teacher shared with you.' }),
      ctx.field('Joining code', code), msg, find));
  }

  function confirm(code, found) {
    const t = found.teacher; let chosen = found.classes.length === 1 ? found.classes[0].id : null;
    const msg = el('p', { class: 'ind-error', role: 'alert' });
    const list = el('div', { class: 'ind-classes', role: 'radiogroup', 'aria-label': 'Choose your class' });
    const join = ctx.busy('Yes, this is my teacher — join', async () => {
      msg.textContent = '';
      if (!chosen) { msg.textContent = 'Choose the class you are in.'; return; }
      try {
        const r = await ctx.api('/independent/join/request', { method: 'POST', body: { code, classId: chosen } });
        ctx.state.memberships = null;
        ctx.toast(r.status === 'active' ? 'You have joined the class.' : 'Request sent. Your teacher will approve it.');
        ctx.go('dashboard');
      } catch (e) { msg.textContent = e.message; }
    }, 'primary');
    function paint() {
      list.replaceChildren(...found.classes.map(c => el('button', {
        type: 'button', role: 'radio', 'aria-checked': String(chosen === c.id), class: 'ind-class' + (chosen === c.id ? ' is-on' : ''),
        on: { click: () => { chosen = c.id; paint(); } }
      }, el('strong', { text: c.name }), el('span', { text: [c.subject, c.gradeLevel].filter(Boolean).join(' · ') }))));
    }
    paint();
    ctx.show(el('section', { class: 'ind-card' },
      el('button', { type: 'button', class: 'ind-link', text: '← Try another code', on: { click: render } }),
      el('p', { class: 'ind-eyebrow', text: 'Teacher found' }),
      el('h2', { text: t.displayName }),
      el('p', { class: 'ind-muted', text: t.headline }),
      t.description ? el('p', { text: t.description }) : null,
      found.classes.length ? el('p', { class: 'ind-label', text: 'Which class are you in?' }) : el('p', { class: 'ind-warn', text: 'This teacher has not opened any classes yet. Ask them to create one.' }),
      list,
      found.joinPolicy === 'approval' ? el('p', { class: 'ind-muted', text: 'Your teacher approves each student, so you may need to wait a little.' }) : null,
      msg, found.classes.length ? join : null));
  }
  return { render };
}
