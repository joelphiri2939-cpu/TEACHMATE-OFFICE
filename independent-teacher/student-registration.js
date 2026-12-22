/* Create an account or sign in. The server creates and checks the account and returns a sign-in token. */
import { signInWithCustomToken } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';

export function createRegistration(ctx) {
  const { el } = ctx;
  let mode = 'login';

  async function finish(result) {
    await signInWithCustomToken(ctx.auth, result.customToken);
    ctx.state.name = (result.identity && result.identity.name) || '';
    ctx.go('dashboard');
  }

  function render() {
    const msg = el('p', { class: 'ind-error', role: 'alert' });
    const name = el('input', { type: 'text', autocomplete: 'name', maxlength: '80', placeholder: 'Your full name' });
    const email = el('input', { type: 'email', autocomplete: 'username', inputmode: 'email', autocapitalize: 'none', spellcheck: 'false' });
    const pass = el('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', maxlength: '100' });
    const register = mode === 'register';
    const submit = ctx.busy(register ? 'Create my account' : 'Sign in', async () => {
      msg.textContent = '';
      try {
        const body = register ? { name: name.value, email: email.value, password: pass.value } : { email: email.value, password: pass.value };
        const result = await ctx.api(register ? '/independent/student-auth/register' : '/independent/student-auth/login', { method: 'POST', body, authed: false });
        await finish(result);
      } catch (e) { msg.textContent = e.message; }
    }, 'primary');
    const tabs = el('div', { class: 'ind-tabs', role: 'tablist' },
      el('button', { type: 'button', role: 'tab', class: 'ind-tab' + (!register ? ' is-on' : ''), text: 'Sign in', on: { click: () => { mode = 'login'; render(); } } }),
      el('button', { type: 'button', role: 'tab', class: 'ind-tab' + (register ? ' is-on' : ''), text: 'Create account', on: { click: () => { mode = 'register'; render(); } } }));
    ctx.show(el('section', { class: 'ind-card' },
      el('button', { type: 'button', class: 'ind-link', text: '← Back', on: { click: () => ctx.backToChooser() } }),
      el('h2', { text: 'Join a private teacher' }),
      el('p', { class: 'ind-lead', text: 'Create a TeachMate account, then enter the joining code your teacher gave you.' }),
      tabs,
      register ? ctx.field('Your full name', name, 'Your teacher sees this name.') : null,
      ctx.field('Email', email), ctx.field('Password', pass, register ? 'At least 8 characters.' : null), msg, submit));
  }
  return { render };
}
