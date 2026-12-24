/* TeachMate Office — students who join an independent teacher.
 *
 * A student creates (or signs in to) a TeachMate account, enters a teacher's joining code, checks that the
 * teacher shown is the right person, picks a class, and waits for approval if the teacher asks for it.
 * School students are not affected: this is a separate entry on the first screen. */
import { getApp } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js';
import { getAuth, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';
import { createRegistration } from './student-registration.js';
import { createLookup } from './teacher-lookup.js';
import { createDashboard } from './student-dashboard.js';
import { createHomework } from './independent-homework.js';

const doc = document;
const BACKEND = String(window.TM_HOMEWORK_BACKEND_URL || 'https://teachmate-homework.onrender.com').replace(/\/+$/, '');
const auth = getAuth(getApp());

function el(tag, props, ...kids) {
  const node = doc.createElement(tag);
  Object.entries(props || {}).forEach(([k, v]) => {
    if (v == null || v === false) return;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'on') Object.entries(v).forEach(([ev, fn]) => node.addEventListener(ev, fn));
    else if (k === 'value') node.value = v;
    else node.setAttribute(k, v === true ? '' : v);
  });
  const add = c => { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(add); else node.appendChild(typeof c === 'object' ? c : doc.createTextNode(String(c))); };
  kids.forEach(add);
  return node;
}

function fail(data, status) {
  const e = new Error((data && data.error) || 'The service could not complete the request.');
  e.code = (data && data.code) || 'server'; e.status = status || 0; return e;
}

async function api(path, { method = 'GET', body, authed = true, headers = {} } = {}) {
  const h = Object.assign({ Accept: 'application/json' }, headers);
  const init = { method, headers: h, credentials: 'omit', cache: 'no-store' };
  if (body !== undefined) { h['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const send = async force => {
    if (authed) {
      if (!auth.currentUser) throw fail({ code: 'auth', error: 'Please sign in again.' }, 401);
      h.Authorization = 'Bearer ' + await auth.currentUser.getIdToken(!!force);
    }
    return fetch(BACKEND + path, init);
  };
  let res;
  try {
    res = await send(false);
    if (res.status === 401 && authed && auth.currentUser) res = await send(true);
    // Reading is safe to repeat: if the server is busy or asks us to slow down, wait a moment and ask again (up to twice).
    for (let attempt = 0; method === 'GET' && attempt < 2 && [429, 502, 503, 504].includes(res.status); attempt += 1) {
      const wait = Math.min(8, Number(res.headers.get('Retry-After')) || (attempt + 1) * 2);
      await new Promise(r => setTimeout(r, wait * 1000 + Math.random() * 600));
      res = await send(false);
    }
  } catch (e) {
    if (e && e.code) throw e;
    throw fail({ code: 'network', error: 'Could not reach TeachMate. Check your connection and try again.' });
  }
  let data = {}; try { data = await res.json(); } catch (_) { /* empty body */ }
  if (!res.ok) throw fail(data, res.status);
  return data;
}

const state = { memberships: null, name: '' };
let rootEl = null; let opened = false;
let screen = 'auth';

const ctx = {
  el, api, auth, state, backend: BACKEND,
  show(node) { rootEl.replaceChildren(node); window.scrollTo(0, 0); },
  go(name, arg) { screen = name; render(arg); },
  busy(label, action, variant) {
    const b = el('button', { type: 'button', class: 'ind-btn' + (variant ? ' ind-btn-' + variant : ''), text: label });
    b.addEventListener('click', () => {
      if (b.disabled) return; b.disabled = true; b.textContent = 'Working…';
      Promise.resolve().then(action).catch(e => ctx.toast(e && e.message || 'Something went wrong.', true))
        .then(() => { if (b.isConnected) { b.disabled = false; b.textContent = label; } });
    });
    return b;
  },
  toast(message, isError) {
    const old = doc.getElementById('ind-toast'); if (old) old.remove();
    const t = el('div', { id: 'ind-toast', class: 'ind-toast' + (isError ? ' is-error' : ''), role: 'status', text: message });
    doc.body.appendChild(t); setTimeout(() => t.remove(), isError ? 6000 : 3000);
  },
  field(label, input, hint) { return el('label', { class: 'ind-field' }, el('span', { text: label }), input, hint ? el('small', { text: hint }) : null); },
  backToChooser() {
    signOutQuiet().then(() => {
      doc.getElementById('view-independent').hidden = true; doc.getElementById('view-choose').hidden = false; opened = false;
    });
  }
};

async function signOutQuiet() { try { await homework.close(); await auth.signOut(); } catch (_) { /* already signed out */ } state.memberships = null; }
ctx.signOut = signOutQuiet;

const registration = createRegistration(ctx);
const lookup = createLookup(ctx);
const dashboard = createDashboard(ctx);
const homework = createHomework(ctx);

function render(arg) {
  if (screen === 'dashboard') return dashboard.render();
  if (screen === 'join') return lookup.render();
  if (screen === 'homework') return homework.render(arg);
  return registration.render();
}

function open() {
  if (!rootEl) rootEl = doc.getElementById('independent-root');
  doc.getElementById('view-choose').hidden = true;
  const auth2 = doc.getElementById('view-auth'); if (auth2) auth2.hidden = true;
  doc.getElementById('view-independent').hidden = false; opened = true;
  screen = auth.currentUser && !auth.currentUser.isAnonymous ? 'dashboard' : 'auth';
  render();
}

// The school sign-in screen calls this for a signed-in student who joined an independent teacher.
function resume() { if (!opened) open(); else if (screen === 'auth' && auth.currentUser) { screen = 'dashboard'; render(); } }

function wire() {
  const btn = doc.getElementById('independent-student-btn');
  if (btn) btn.addEventListener('click', open);
}
if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', wire); else wire();

onAuthStateChanged(auth, user => { if (!user && opened && screen !== 'auth') { screen = 'auth'; render(); } });

window.TMIndependentOffice = Object.freeze({ open, resume });
window.dispatchEvent(new Event('tm-independent-office-ready'));
