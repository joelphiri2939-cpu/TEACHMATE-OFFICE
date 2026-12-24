/* Create an account or sign in. The server creates and checks the account and returns a sign-in token. */
import { signInWithCustomToken } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';

export function createRegistration(ctx) {
  const { el } = ctx;
  let mode = 'login';
  let notice = '';
  let captchaToken = '';

  // Optional human check. It only appears when the page sets window.TM_TURNSTILE_SITEKEY (Cloudflare Turnstile).
  function captchaBox() {
    const key = window.TM_TURNSTILE_SITEKEY;
    if (!key) return null;
    const box = el('div', { class: 'ind-captcha' });
    const draw = () => { try { window.turnstile.render(box, { sitekey: key, callback: t => { captchaToken = t; }, 'expired-callback': () => { captchaToken = ''; } }); } catch (_) { /* the server decides if it was needed */ } };
    if (window.turnstile) setTimeout(draw, 0);
    else { const s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true; s.onload = draw; document.head.appendChild(s); }
    return box;
  }

  async function finish(result) {
    if (!result.customToken) {
      // The account was created but the sign-in token could not be made right now. Nothing is lost: just sign in.
      mode = 'login'; notice = 'Your account is ready. Please sign in with your new password.'; render(); return;
    }
    await signInWithCustomToken(ctx.auth, result.customToken);
    ctx.state.name = (result.identity && result.identity.name) || '';
    ctx.go('dashboard');
  }

  function render() {
    const msg = el('p', { class: 'ind-error', role: 'alert' });
    const info = el('p', { class: 'ind-lead', role: 'status', text: notice }); notice = '';
    const name = el('input', { type: 'text', autocomplete: 'name', maxlength: '80', placeholder: 'Your full name' });
    const email = el('input', { type: 'email', autocomplete: 'username', inputmode: 'email', autocapitalize: 'none', spellcheck: 'false' });
    const pass = el('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', maxlength: '100' });
    const register = mode === 'register';
    const submit = ctx.busy(register ? 'Create my account' : 'Sign in', async () => {
      msg.textContent = '';
      try {
        const body = register ? { name: name.value, email: email.value, password: pass.value, captchaToken } : { email: email.value, password: pass.value };
        const result = await ctx.api(register ? '/independent/student-auth/register' : '/independent/student-auth/login', { method: 'POST', body, authed: false });
        await finish(result);
      } catch (e) { msg.textContent = e.message; }
    }, 'primary');
    const forgot = register ? null : ctx.busy('Forgot password?', async () => {
      msg.textContent = '';
      if (!email.value.trim()) { msg.textContent = 'Type your email above first.'; return; }
      const r = await ctx.api('/independent/student-auth/reset', { method: 'POST', body: { email: email.value }, authed: false });
      info.textContent = r.message || 'If that email has an account, a reset link is on its way.';
    });
    const tabs = el('div', { class: 'ind-tabs', role: 'tablist' },
      el('button', { type: 'button', role: 'tab', class: 'ind-tab' + (!register ? ' is-on' : ''), text: 'Sign in', on: { click: () => { mode = 'login'; render(); } } }),
      el('button', { type: 'button', role: 'tab', class: 'ind-tab' + (register ? ' is-on' : ''), text: 'Create account', on: { click: () => { mode = 'register'; render(); } } }));
    ctx.show(el('section', { class: 'ind-card' },
      el('button', { type: 'button', class: 'ind-link', text: '← Back', on: { click: () => ctx.backToChooser() } }),
      el('h2', { text: 'Join a private teacher' }),
      el('p', { class: 'ind-lead', text: 'Create a TeachMate account, then enter the joining code your teacher gave you.' }),
      tabs,
      register ? ctx.field('Your full name', name, 'Your teacher sees this name.') : null,
      info,
      ctx.field('Email', email), ctx.field('Password', pass, register ? 'At least 8 characters.' : null), register ? captchaBox() : null, msg, submit, forgot));
  }
  return { render };
}
