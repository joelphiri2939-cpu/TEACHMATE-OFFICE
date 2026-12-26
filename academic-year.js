/*
 * TeachMate - Academic Year Management (head teacher and authorised admins).
 * This file only shows information and sends choices. The TeachMate service decides what is allowed and
 * makes every change, so nothing here can promote a student on its own.
 */
import { getApps } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';

const BACKEND = 'https://teachmate-homework.onrender.com';
const TABS = [['overview', 'Overview'], ['settings', 'Year & rules'], ['review', 'Review'], ['run', 'Promotion'], ['streams', 'Streams'], ['history', 'History & audit']];
const LABEL = { promote: 'To be promoted', repeat: 'Repeating', complete: 'Completing final grade', review: 'Need a decision', transferred: 'Transferred', withdrawn: 'Withdrawn', excluded: 'Excluded', already: 'Already moved' };
const STATUS = { preparing: 'Preparing', ready: 'Ready for review, awaiting approval', approved: 'Approved', processing: 'Processing', partially_completed: 'Partially completed', requires_attention: 'Requires attention', completed: 'Completed', cancelled: 'Cancelled' };

const S = { tab: 'overview', data: null, rows: [], next: null, filter: { bucket: 'review', grade: '', q: '', processing: '' }, selected: new Set(), busy: '', error: '', note: '', changed: false, running: false };
let box = null;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gradeName = (g) => !g ? '—' : g === 'complete' ? 'Completed' : g.startsWith('grade') ? 'Grade ' + g.slice(5) : g.startsWith('form') ? 'Form ' + g.slice(4) : g === 'ece-level-1' ? 'ECE Level 1' : g === 'ece-2' ? 'ECE 2' : esc(g);
const ORDER = ['ece-level-1', 'ece-2', 'grade1', 'grade2', 'grade3', 'grade4', 'grade5', 'grade6', 'grade7', 'form1', 'form2', 'form3', 'form4', 'form5', 'form6'];
const className = (id) => (S.data?.classes || []).find((c) => c.id === id)?.name || id || '—';
const grades = () => {
  const all = new Set((S.data?.classes || []).map((c) => c.gradeId).filter(Boolean));
  Object.entries(S.data?.settings?.rules || {}).forEach(([a, b]) => { all.add(a); if (b !== 'complete') all.add(b); });
  return [...all].sort((a, b) => ((ORDER.indexOf(a) + 1) || 99) - ((ORDER.indexOf(b) + 1) || 99));
};

async function api(method, path, body) {
  if (!navigator.onLine) throw new Error('You are offline. Connect to the internet and try again. Work already done is safe.');
  const app = getApps()[0];
  const user = app && getAuth(app).currentUser;
  if (!user) throw new Error('Please sign in again.');
  const token = await user.getIdToken();
  let response;
  try {
    response = await fetch(BACKEND + '/academic' + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  } catch (e) { throw new Error('Could not reach the TeachMate service. It may be waking up; wait a minute and try again.'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const err = new Error(data.error || `The service refused the request (${response.status}).`); err.code = data.code; throw err; }
  return data;
}

async function act(label, work) {
  if (S.busy) return;
  S.busy = label; S.error = ''; S.note = ''; render();
  try { await work(); } catch (e) { S.error = e.message; }
  S.busy = ''; render();
}
const refresh = async () => { S.data = await api('GET', '/status'); };

async function loadRows(more) {
  const op = S.data?.operation;
  if (!op) { S.rows = []; return; }
  const f = S.filter;
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
  if (more && S.next) q.set('cursor', S.next);
  const r = await api('GET', `/operations/${op.id}/records?${q}`);
  S.rows = more ? S.rows.concat(r.records) : r.records; S.next = r.next;
  if (!more) S.selected.clear();
}

async function loadStreams(more) {
  const q = new URLSearchParams({ state: S.streamState || 'unassigned' });
  if (S.streamGrade) q.set('grade', S.streamGrade);
  if (more && S.streamNext) q.set('cursor', S.streamNext);
  const r = await api('GET', `/students?${q}`);
  S.students = more ? S.students.concat(r.students) : r.students; S.streamNext = r.next; S.streamCounts = r;
  if (!more) S.selected.clear();
}

async function preparePlan() {
  let { operation } = await api('POST', '/operations', {});
  while (operation.status === 'preparing') {
    S.busy = `Examining students… ${operation.scanned || 0} done`; render();
    operation = (await api('POST', `/operations/${operation.id}/prepare`)).operation;
  }
  await refresh();
  if (S.tab === 'review') await loadRows();
}

async function runTransfers() {
  S.running = true;
  try {
    for (;;) {
      if (!S.running) break;
      const r = await api('POST', `/operations/${S.data.operation.id}/process`);
      S.changed = true; S.data.operation = r.operation; S.data.counts = r.counts;
      S.busy = `Moving students… ${r.counts.done} done, ${r.counts.pending} waiting`; render();
      if (r.done) break;
    }
  } finally { S.running = false; await refresh().catch(() => {}); }
}

// ── views ───────────────────────────────────────────────────────────────────
const btn = (action, text, kind = '', extra = '') => `<button class="ay-btn ${kind}" data-a="${action}" ${extra} ${S.busy && action !== 'pause' && action !== 'close' ? 'disabled' : ''}>${text}</button>`;
const stat = (n, text, action = '') => `<button class="ay-stat" ${action ? `data-a="bucket" data-v="${action}"` : 'disabled'}><b>${esc(n ?? 0)}</b><span>${text}</span></button>`;

function overview() {
  const { settings, operation: op, counts, unassigned, reminders } = S.data;
  let next;
  if (!settings) next = btn('tab', 'Set up the academic year', 'main', 'data-v="settings"');
  else if (!op || op.status === 'cancelled') next = btn('prepare', 'Prepare the promotion plan', 'main');
  else if (op.status === 'preparing') next = btn('prepare', 'Continue preparing', 'main');
  else if (op.status === 'ready') next = btn('tab', 'Review the plan', 'main', 'data-v="review"');
  else if (op.status === 'completed') next = unassigned ? btn('tab', 'Assign students to streams', 'main', 'data-v="streams"') : btn('tab', 'Start the new year', 'main', 'data-v="run"');
  else next = btn('tab', 'Open the promotion', 'main', 'data-v="run"');
  if (S.data.outdated) next = '<p class="ay-warn">Students or rules changed after this plan was made.</p>' + btn('prepare', 'Prepare a new plan', 'main');
  return `<div class="ay-card"><h3>${settings ? `Academic year ${esc(settings.currentYear)} → ${esc(settings.nextYear)}` : 'Academic year not set up'}</h3>
    <p>Promotion: <strong>${op ? STATUS[op.status] : 'Not started'}</strong></p>${next}</div>
    ${reminders.length ? `<div class="ay-card"><h3>Reminders</h3><ul>${reminders.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>` : ''}
    ${counts ? `<div class="ay-grid">${Object.keys(LABEL).map((k) => stat(counts[k], LABEL[k], k)).join('')}${stat(counts.total, 'Students examined')}</div>` : ''}
    ${S.data.role === 'headteacher' ? `<div class="ay-card"><h3>Permissions</h3><p>Only you can approve until you allow an administrator.</p>${btn('perms', 'Choose administrators')}
      ${(S.admins || []).map((a) => `<label class="ay-check"><input type="checkbox" data-perm="${esc(a.uid)}" ${a.allowed ? 'checked' : ''}> <span>${esc(a.name)}<small>${esc(a.email)}</small></span></label>`).join('')}
      ${S.admins && !S.admins.length ? '<p>No approved administrators yet.</p>' : ''}</div>` : ''}`;
}

function settingsView() {
  const s = S.data.settings || {};
  const year = new Date().getFullYear();
  const list = [...new Set([...grades(), ...ORDER])].sort((a, b) => ((ORDER.indexOf(a) + 1) || 99) - ((ORDER.indexOf(b) + 1) || 99));
  const used = new Set(grades());
  const suggested = (g) => s.rules ? s.rules[g] || '' : used.has(g) ? (ORDER.slice(ORDER.indexOf(g) + 1).find((x) => used.has(x)) || 'complete') : '';
  const field = (id, label, type, value) => `<label class="ay-field">${label}<input id="ay-${id}" type="${type}" value="${esc(value || '')}"></label>`;
  return `<div class="ay-card"><h3>Calendar</h3><div class="ay-form">
    ${field('currentYear', 'Current year', 'number', s.currentYear || year)}${field('nextYear', 'Next year', 'number', s.nextYear || year + 1)}
    ${field('startDate', 'Year started', 'date', s.startDate)}${field('endDate', 'Year ends', 'date', s.endDate)}
    ${field('preparationDate', 'Start preparing promotion on', 'date', s.preparationDate)}${field('reviewDeadline', 'Review deadline (optional)', 'date', s.reviewDeadline)}
    ${field('nextStartDate', 'New year begins', 'date', s.nextStartDate)}</div></div>
    <div class="ay-card"><h3>Grade progression</h3><p>${s.rules ? '' : 'These are suggestions from your classes. Check them before saving. '}Leave a grade you do not offer as “Not offered”.</p>
    <div class="ay-form">${list.map((g) => `<label class="ay-field">${gradeName(g)} goes to<select data-rule="${g}"><option value="">Not offered / decide by hand</option>${list.filter((x) => x !== g).map((x) => `<option value="${x}" ${suggested(g) === x ? 'selected' : ''}>${gradeName(x)}</option>`).join('')}<option value="complete" ${suggested(g) === 'complete' ? 'selected' : ''}>Completes school</option></select></label>`).join('')}</div>
    ${btn('save', 'Save year and rules', 'main')}</div>`;
}

const gradeSelect = (name, value) => `<select data-f="${name}"><option value="">All grades</option>${grades().map((g) => `<option value="${g}" ${value === g ? 'selected' : ''}>${gradeName(g)}</option>`).join('')}</select>`;

function reviewView() {
  const op = S.data.operation;
  if (!op || op.status === 'preparing' || op.status === 'cancelled') return `<div class="ay-card"><p>There is no plan to review yet.</p>${btn('prepare', 'Prepare the promotion plan', 'main')}</div>`;
  const editable = op.status === 'ready';
  const canPick = (r) => r.category !== 'already' && (editable || r.processing === 'failed');
  return `<div class="ay-card"><div class="ay-row">
      <select data-f="bucket"><option value="">All students</option>${Object.entries(LABEL).map(([k, v]) => `<option value="${k}" ${S.filter.bucket === k ? 'selected' : ''}>${v} (${S.data.counts[k]})</option>`).join('')}</select>
      ${gradeSelect('grade', S.filter.grade)}
      <select data-f="processing"><option value="">Any progress</option><option value="failed" ${S.filter.processing === 'failed' ? 'selected' : ''}>Failed</option><option value="pending" ${S.filter.processing === 'pending' ? 'selected' : ''}>Waiting</option><option value="done" ${S.filter.processing === 'done' ? 'selected' : ''}>Moved</option></select>
      <input data-f="q" placeholder="Search name or ID" value="${esc(S.filter.q)}">${btn('search', 'Search')}</div>
    <div class="ay-row">${btn('selectAll', 'Select shown (up to 100)')}
      ${btn('decide', 'Promote', '', 'data-v="promote"')}${btn('decide', 'Repeat', '', 'data-v="repeat"')}${btn('decide', 'Completes school', '', 'data-v="complete"')}
      ${btn('decide', 'Exclude', '', 'data-v="exclude"')}${btn('decide', 'Withdrawn', '', 'data-v="withdrawn"')}${btn('decide', 'Transferred', '', 'data-v="transferred"')}
      <label>Special grade for “Promote” <select id="ay-special"><option value="">Follow the rule</option>${grades().map((g) => `<option value="${g}">${gradeName(g)}</option>`).join('')}</select></label></div></div>
    <div class="ay-table"><table><thead><tr><th></th><th>Student</th><th>Now</th><th>Proposed</th><th>Notes</th></tr></thead><tbody>
    ${S.rows.map((r) => `<tr><td>${canPick(r) ? `<input type="checkbox" data-pick="${esc(r.studentId)}" ${S.selected.has(r.studentId) ? 'checked' : ''}>` : ''}</td>
      <td>${esc(r.name)}<small>${esc(r.officialId)}</small></td><td>${gradeName(r.fromGradeId)}<small>${esc(r.fromClassName)}</small></td>
      <td>${LABEL[r.bucket]}${r.toGradeId && r.bucket !== 'excluded' ? `<small>→ ${gradeName(r.toGradeId)}</small>` : ''}</td>
      <td>${esc(r.error || (r.warnings || []).join(' '))}${r.processing === 'done' ? 'Moved' : ''}${r.decidedBy ? '<small>Changed by hand</small>' : ''}</td></tr>`).join('') || '<tr><td colspan="5">No students match.</td></tr>'}
    </tbody></table></div>${S.next ? btn('more', 'Show more') : ''}`;
}

function runView() {
  const { operation: op, counts: c, unassigned } = S.data;
  if (!op || !c) return '<div class="ay-card"><p>Prepare and review a plan first.</p></div>';
  const moving = c.promote + c.repeat + c.complete;
  const percent = moving ? Math.round((c.done / moving) * 100) : 0;
  let out = `<div class="ay-card"><h3>${STATUS[op.status]}</h3><div class="ay-bar"><i style="width:${percent}%"></i></div>
    <div class="ay-grid">${stat(c.total, 'Total records')}${stat(c.done, 'Moved')}${stat(c.pending, 'Waiting')}${stat(c.failed, 'Failed')}${stat(c.excluded, 'Excluded')}</div>
    <p>Last activity: ${esc(op.lastActivityAt ? new Date(op.lastActivityAt).toLocaleString() : '—')}</p>`;
  if (op.status === 'ready') {
    out += `<h3>Approve academic year grade promotion</h3><table><tbody>
      ${[['Year being closed', op.fromYear], ['Year being prepared', op.toYear], ['Students to be promoted', c.promote], ['Repeating', c.repeat], ['Completing final grade', c.complete], ['Still need a decision', c.review], ['Excluded, transferred or withdrawn', c.excluded + c.transferred + c.withdrawn], ['Student records that will change', c.pending]].map(([a, b]) => `<tr><th>${a}</th><td>${esc(b)}</td></tr>`).join('')}</tbody></table>
      ${c.review ? `<label class="ay-check"><input type="checkbox" id="ay-leave"> Leave the ${c.review} undecided student(s) where they are</label>` : ''}
      <p class="ay-warn">Moved students will have no stream until you assign one. This cannot be undone with one button.</p>
      <label class="ay-check"><input type="checkbox" id="ay-sure"> I have checked this plan and approve it</label>${btn('approve', 'Approve and move students', 'main')}`;
  } else if (!['completed', 'cancelled'].includes(op.status)) {
    out += `${S.running ? btn('pause', 'Pause') : btn('run', 'Continue', 'main')} ${c.failed ? btn('retry', 'Retry failed') + btn('failed', 'See failed students') : ''}`;
  }
  if (!['completed', 'cancelled'].includes(op.status)) out += ` ${btn('cancel', 'Cancel this promotion', 'danger')}`;
  out += '</div>';
  if (['completed', 'partially_completed', 'requires_attention'].includes(op.status)) {
    out += `<div class="ay-card"><h3>Start the ${esc(op.toYear)} academic year</h3><ul>
      <li>Promotion complete: ${op.status === 'completed' ? 'Yes' : 'No'}</li><li>Failed transfers: ${c.failed}</li><li>Awaiting a decision: ${c.review}</li><li>Without a stream: ${unassigned}</li></ul>
      ${c.failed || c.review ? '<label class="ay-check"><input type="checkbox" id="ay-accept"> Start the year even though some students are unresolved</label>' : ''}
      ${btn('activate', `Start ${esc(op.toYear)}`, 'main')}</div>`;
  }
  return out + btn('csv', 'Download the transition report (CSV)');
}

function streamsView() {
  const list = S.students || []; const c = S.streamCounts || {};
  return `<div class="ay-grid">${stat(c.unassigned, 'Unassigned')}${stat(c.assigned, 'Assigned')}</div>
    <div class="ay-card"><div class="ay-row"><select data-f="streamState"><option value="unassigned">Unassigned</option><option value="assigned" ${S.streamState === 'assigned' ? 'selected' : ''}>Assigned (change)</option></select>
    ${gradeSelect('streamGrade', S.streamGrade)}<input id="ay-find" placeholder="Search name or ID" value="${esc(S.find || '')}"></div>
    <div class="ay-row">${btn('selectAll', 'Select shown (up to 100)')}<select id="ay-class"><option value="">Choose stream…</option>${(S.data.classes || []).filter((x) => !S.streamGrade || x.gradeId === S.streamGrade).map((x) => `<option value="${esc(x.id)}">${esc(x.name)} (${gradeName(x.gradeId)})</option>`).join('')}</select>${btn('assign', 'Assign selected', 'main')}</div></div>
    <div class="ay-table"><table><thead><tr><th></th><th>Student</th><th>Year and grade</th><th>Previous stream</th><th>Stream</th></tr></thead><tbody>
    ${list.map((s) => `<tr data-name="${esc((s.name + ' ' + s.officialId).toLowerCase())}" ${S.find && !(s.name + ' ' + s.officialId).toLowerCase().includes(S.find.toLowerCase()) ? 'hidden' : ''}><td><input type="checkbox" data-pick="${esc(s.id)}" ${S.selected.has(s.id) ? 'checked' : ''}></td><td>${esc(s.name)}<small>${esc(s.officialId)}</small></td><td>${esc(s.academicYear)}<small>${gradeName(s.gradeId)}</small></td><td>${esc(className(s.previousClassId))}</td><td>${s.classId ? esc(className(s.classId)) : 'Unassigned'}</td></tr>`).join('') || '<tr><td colspan="5">No students here.</td></tr>'}
    </tbody></table></div>${S.streamNext ? btn('more', 'Show more') : ''}`;
}

function historyView() {
  const past = S.data.settings?.history || [];
  return `<div class="ay-card"><h3>A student's year-by-year record</h3><div class="ay-row"><input id="ay-sid" placeholder="Student record ID">${btn('lookup', 'Show')}</div>
    ${S.enrolments ? `<table><thead><tr><th>Year</th><th>Grade</th><th>Class</th><th>Outcome</th></tr></thead><tbody>${S.enrolments.map((e) => `<tr><td>${esc(e.academicYear)}</td><td>${gradeName(e.gradeId)}</td><td>${esc(className(e.classId))}</td><td>${esc(e.enrolmentStatus)}</td></tr>`).join('') || '<tr><td colspan="4">No history found.</td></tr>'}</tbody></table>` : ''}</div>
    <div class="ay-card"><h3>Completed years</h3>${past.length ? `<ul>${past.map((p) => `<li>${esc(p.year)}: new year started ${esc(new Date(p.activatedNext).toLocaleDateString())}</li>`).join('')}</ul>` : '<p>None yet.</p>'}</div>
    <div class="ay-card"><h3>Audit log</h3>${btn('audit', 'Load audit log')}<div class="ay-table"><table><tbody>${(S.log || []).map((e) => `<tr><td>${esc(new Date(e.at).toLocaleString())}</td><td>${esc(e.actorName)}<small>${esc(e.actorRole)}</small></td><td>${esc(e.action.replace(/_/g, ' '))}<small>${esc(e.studentName || '')}</small></td></tr>`).join('')}</tbody></table></div>${S.logNext ? btn('moreLog', 'Show more') : ''}</div>`;
}

function render() {
  if (!box) return;
  const views = { overview, settings: settingsView, review: reviewView, run: runView, streams: streamsView, history: historyView };
  // Keep what was typed or ticked when the screen is redrawn.
  const kept = {};
  box.querySelectorAll('input[id],select[id]').forEach((el) => { kept[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
  const rules = {};
  box.querySelectorAll('[data-rule]').forEach((el) => { rules[el.dataset.rule] = el.value; });
  const scroll = box.querySelector('main')?.scrollTop || 0;
  box.innerHTML = `<header><strong>Academic Year Management</strong>${btn('close', 'Close')}</header>
    <nav>${TABS.map(([k, v]) => `<button data-a="tab" data-v="${k}" class="${S.tab === k ? 'on' : ''}" ${S.busy ? 'disabled' : ''}>${v}</button>`).join('')}</nav>
    <main>${S.error ? `<div class="ay-msg bad">${esc(S.error)}</div>` : ''}${S.note ? `<div class="ay-msg">${esc(S.note)}</div>` : ''}${S.busy ? `<div class="ay-msg">${esc(S.busy)}</div>` : ''}
    ${S.data ? views[S.tab]() : S.busy ? '' : btn('reload', 'Try again', 'main')}</main>`;
  if (S.keepTab === S.tab) {
    Object.entries(kept).forEach(([id, v]) => { const el = box.querySelector('#' + id); if (el) { if (el.type === 'checkbox') el.checked = v; else el.value = v; } });
    Object.entries(rules).forEach(([g, v]) => { const el = box.querySelector(`[data-rule="${g}"]`); if (el) el.value = v; });
    box.querySelector('main').scrollTop = scroll;
  }
  S.keepTab = S.tab;
}

async function openTab(tab) {
  S.tab = tab; S.selected.clear(); S.rows = []; S.next = null;
  await act('Loading…', async () => {
    await refresh();
    if (tab === 'review') await loadRows();
    if (tab === 'streams') await loadStreams();
  });
}

function csvDownload(rows) {
  // A leading =, +, - or @ would be run as a formula by spreadsheet programs.
  const cell = (v) => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };
  const head = ['Student ID', 'Name', 'From grade', 'From class', 'Decision', 'To grade', 'Progress', 'Problem'];
  const body = rows.map((r) => [r.officialId, r.name, gradeName(r.fromGradeId), r.fromClassName, LABEL[r.bucket], r.toGradeId ? gradeName(r.toGradeId) : '', r.processing, r.error]);
  const url = URL.createObjectURL(new Blob([[head, ...body].map((l) => l.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = `promotion ${S.data.operation.fromYear}-${S.data.operation.toYear}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const value = (id) => box.querySelector('#' + id)?.value || '';
const ticked = (id) => !!box.querySelector('#' + id)?.checked;

const actions = {
  close() { if (S.running && !confirm('Students are still being moved. You can continue later. Close now?')) return; S.running = false; box.remove(); box = null; if (S.changed) location.reload(); },
  tab: (v) => openTab(v),
  reload: () => openTab(S.tab),
  bucket: (v) => { S.filter = { bucket: v, grade: '', q: '', processing: '' }; openTab('review'); },
  failed: () => { S.filter = { bucket: '', grade: '', q: '', processing: 'failed' }; openTab('review'); },
  prepare: () => act('Preparing the plan…', async () => { await preparePlan(); S.note = 'The plan is ready. Review it before approving.'; }),
  save: () => {
    const body = {};
    ['currentYear', 'nextYear', 'startDate', 'endDate', 'preparationDate', 'reviewDeadline', 'nextStartDate'].forEach((f) => { body[f] = value('ay-' + f); });
    body.rules = {};
    box.querySelectorAll('[data-rule]').forEach((el) => { if (el.value) body.rules[el.dataset.rule] = el.value; });
    act('Saving…', async () => { await api('PUT', '/settings', body); await refresh(); S.note = 'Saved.'; });
  },
  search: () => act('Searching…', () => loadRows()),
  more: () => act('Loading…', () => (S.tab === 'review' ? loadRows(true) : loadStreams(true))),
  selectAll: () => { box.querySelectorAll('tbody tr:not([hidden]) [data-pick]').forEach((el) => { if (S.selected.size < 100) { S.selected.add(el.dataset.pick); el.checked = true; } }); },
  decide: (decision) => {
    if (!S.selected.size) { S.error = 'Tick at least one student first.'; return render(); }
    const toGradeId = decision === 'promote' ? value('ay-special') : '';
    if (!confirm(`Apply this decision to ${S.selected.size} student(s)?`)) return;
    act('Saving decisions…', async () => {
      const r = await api('POST', `/operations/${S.data.operation.id}/decisions`, { studentIds: [...S.selected], decision, toGradeId });
      const bad = r.results.filter((x) => !x.ok);
      await refresh(); await loadRows();
      if (bad.length) S.error = `${bad.length} could not be changed. ${bad[0].error}`; else S.note = 'Decisions saved.';
    });
  },
  approve: () => {
    if (!ticked('ay-sure')) { S.error = 'Tick “I have checked this plan” first.'; return render(); }
    const c = S.data.counts; const leaveUnresolved = ticked('ay-leave');
    act('Approving…', async () => {
      await api('POST', `/operations/${S.data.operation.id}/approve`, { version: S.data.operation.version, expect: { promote: c.promote, repeat: c.repeat, complete: c.complete, review: c.review, excluded: c.excluded }, leaveUnresolved });
      await refresh(); await runTransfers();
    });
  },
  run: () => act('Moving students…', runTransfers),
  pause: () => { S.running = false; S.busy = 'Pausing after this group…'; render(); },
  retry: () => act('Retrying…', async () => { await api('POST', `/operations/${S.data.operation.id}/retry`); await refresh(); await runTransfers(); }),
  cancel: () => { if (confirm('Cancel this promotion? Students already moved stay moved.')) act('Cancelling…', async () => { await api('POST', `/operations/${S.data.operation.id}/cancel`); await refresh(); }); },
  activate: () => {
    if (!confirm(`Start the ${S.data.operation.toYear} academic year now?`)) return;
    const acceptOutstanding = ticked('ay-accept');
    act('Starting the new year…', async () => { await api('POST', '/activate', { acceptOutstanding }); await refresh(); S.tab = 'overview'; S.note = 'The new academic year has started.'; });
  },
  assign: () => {
    const classId = value('ay-class');
    if (!classId || !S.selected.size) { S.error = 'Tick students and choose a stream.'; return render(); }
    act('Assigning…', async () => {
      const r = await api('POST', '/assign', { studentIds: [...S.selected], classId });
      const bad = r.results.filter((x) => !x.ok);
      S.changed = true; await refresh(); await loadStreams();
      if (bad.length) S.error = `${bad.length} were not assigned. ${bad[0].error}`; else S.note = `${r.results.length} student(s) assigned to ${className(classId)}.`;
    });
  },
  lookup: () => { const id = value('ay-sid').trim(); if (id) act('Loading…', async () => { S.enrolments = (await api('GET', `/students/${encodeURIComponent(id)}/history`)).enrolments; }); },
  audit: () => act('Loading…', async () => { const r = await api('GET', '/audit'); S.log = r.entries; S.logNext = r.next; }),
  moreLog: () => act('Loading…', async () => { const r = await api('GET', `/audit?cursor=${S.logNext}`); S.log = S.log.concat(r.entries); S.logNext = r.next; }),
  csv: () => act('Building the report…', async () => {
    let rows = []; let cursor = '';
    do {
      const r = await api('GET', `/operations/${S.data.operation.id}/records${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`);
      rows = rows.concat(r.records); cursor = r.next;
      S.busy = `Building the report… ${rows.length}`; render();
    } while (cursor);
    csvDownload(rows);
  }),
  perms: () => act('Loading…', async () => { S.admins = (await api('GET', '/permissions')).admins; })
};

const CSS = `
#ay{position:fixed;inset:0;z-index:9000;background:var(--surface,#f4f5f7);color:var(--text,#101828);display:flex;flex-direction:column;font-size:14px}
#ay header{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 14px;background:var(--green-deep,#0a1224);color:#fff}
#ay nav{display:flex;overflow-x:auto;gap:4px;padding:8px;background:var(--card,#fff);flex:none}
#ay nav button{white-space:nowrap;border:0;background:none;padding:8px 12px;border-radius:8px;cursor:pointer;color:inherit}
#ay nav button.on{background:var(--green,#2552d9);color:#fff}
#ay main{flex:1;overflow:auto;padding:12px;max-width:1000px;width:100%;margin:0 auto;box-sizing:border-box}
#ay .ay-card{background:var(--card,#fff);border-radius:12px;padding:14px;margin-bottom:12px}
#ay h3{margin:0 0 8px;font-size:16px}
#ay .ay-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin-bottom:12px}
#ay .ay-stat{border:1px solid var(--green-mid,#b4c6fa);background:var(--card,#fff);border-radius:10px;padding:10px;text-align:left;color:inherit}
#ay .ay-stat b{display:block;font-size:22px}
#ay .ay-row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px;align-items:center}
#ay .ay-form{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin-bottom:12px}
#ay .ay-field{display:flex;flex-direction:column;gap:4px}
#ay .ay-check{display:flex;gap:8px;margin:10px 0;align-items:center}
#ay input:not([type=checkbox]),#ay select{padding:8px;border:1px solid #ccd;border-radius:8px;font-size:14px;max-width:100%;background:#fff;color:#101828}
#ay .ay-btn{border:1px solid var(--green,#2552d9);background:#fff;color:var(--green-dark,#1b3fa6);border-radius:8px;padding:8px 12px;cursor:pointer}
#ay .ay-btn.main{background:var(--green,#2552d9);color:#fff}
#ay .ay-btn.danger{border-color:#b42318;color:#b42318}
#ay .ay-btn:disabled{opacity:.5}
#ay .ay-table{overflow-x:auto;background:var(--card,#fff);border-radius:12px;margin-bottom:12px}
#ay table{width:100%;border-collapse:collapse}
#ay th,#ay td{text-align:left;padding:8px;border-bottom:1px solid #e6e6ee;vertical-align:top}
#ay small{display:block;color:var(--text-3,#667)}
#ay .ay-bar{height:10px;background:#e6e6ee;border-radius:5px;margin-bottom:10px}
#ay .ay-bar i{display:block;height:100%;background:var(--green,#2552d9);border-radius:5px}
#ay .ay-msg{background:var(--green-light,#eef2ff);border-radius:8px;padding:10px;margin-bottom:10px}
#ay .ay-msg.bad{background:#fdecea;color:#8a1c12}
#ay .ay-warn{color:#8a5a00}`;

window.openAcademicYear = async function () {
  if (box) return;
  if (!document.getElementById('ay-css')) { const st = document.createElement('style'); st.id = 'ay-css'; st.textContent = CSS; document.head.appendChild(st); }
  box = document.createElement('div');
  box.id = 'ay';
  document.body.appendChild(box);
  box.addEventListener('click', (e) => {
    const el = e.target.closest('[data-a]');
    if (el) actions[el.dataset.a]?.(el.dataset.v);
  });
  box.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.pick) {
      if (t.checked && S.selected.size >= 100) t.checked = false;
      else if (t.checked) S.selected.add(t.dataset.pick); else S.selected.delete(t.dataset.pick);
    } else if (t.dataset.perm) {
      act('Saving permission…', async () => { await api('POST', '/permissions', { uid: t.dataset.perm, allowed: t.checked }); S.admins = (await api('GET', '/permissions')).admins; });
    } else if (t.dataset.f === 'streamState' || t.dataset.f === 'streamGrade') {
      S[t.dataset.f] = t.value; act('Loading…', () => loadStreams());
    } else if (t.dataset.f) {
      S.filter[t.dataset.f] = t.value; if (t.dataset.f !== 'q') act('Loading…', () => loadRows());
    }
  });
  box.addEventListener('input', (e) => {
    if (e.target.id !== 'ay-find') return;
    S.find = e.target.value;
    box.querySelectorAll('tr[data-name]').forEach((tr) => { tr.hidden = !tr.dataset.name.includes(S.find.toLowerCase()); });
  });
  S.tab = 'overview'; S.data = null; S.keepTab = '';
  await openTab('overview');
  // The plan is prepared by itself once the school's preparation date arrives. Nothing is moved.
  const d = S.data;
  if (d?.settings?.preparationDate && !d.operation && new Date().toISOString().slice(0, 10) >= d.settings.preparationDate) actions.prepare();
};
