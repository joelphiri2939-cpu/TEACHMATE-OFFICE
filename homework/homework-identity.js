/*
 * TeachMate Office — student homework identity and session manager.
 *
 * Uses the existing default Firebase app and the shared Render homework API.
 * Password verification and all authorization decisions remain server-side.
 */
import { getApp } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js';
import {
  getAuth, signInWithCustomToken, onAuthStateChanged, signOut
} from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js';

const DEFAULT_RENDER_URL = 'https://teachmate-homework.onrender.com';
const INACTIVE_STATES = new Set(['inactive', 'withdrawn', 'archived', 'suspended']);

function makeError(data, status) {
  const error = new Error(data && data.error || 'The homework service could not complete the request.');
  error.code = data && data.code || (status === 401 ? 'auth' : status === 403 ? 'forbidden' : 'server');
  error.status = status || 0;
  return error;
}

export function createHomeworkIdentity(options = {}) {
  const renderUrl = String(options.renderUrl || DEFAULT_RENDER_URL).replace(/\/$/, '');
  const auth = getAuth(getApp());
  let identity = null;
  let initialized = false;
  let initPromise = null;
  let unsubscribeAuth = null;
  let signingIn = false;
  let suppressedUid = null;
  let destroyed = false;
  const listeners = new Set();

  function emit(next) {
    identity = next;
    for (const callback of [...listeners]) {
      try { callback(identity); } catch (error) { console.error('Homework identity listener failed:', error); }
    }
  }

  async function identityFromUser(user) {
    if (!user) return null;
    const result = await user.getIdTokenResult();
    const claims = result.claims || {};
    if (claims.role !== 'student' || !claims.schoolId || !claims.studentId || !claims.classId) return null;
    const accountStatus = String(claims.accountStatus || 'active').toLowerCase();
    if (accountStatus !== 'active' || INACTIVE_STATES.has(String(claims.status || '').toLowerCase())) return null;
    return Object.freeze({
      uid: user.uid,
      role: 'student',
      schoolId: String(claims.schoolId),
      studentId: String(claims.studentId),
      officialStudentId: String(claims.officialStudentId || claims.loginId || claims.studentId),
      studentRecordId: String(claims.studentId),
      classId: String(claims.classId),
      name: String(claims.name || 'Student'),
      className: String(claims.className || claims.classId),
      schoolName: String(claims.schoolName || ''),
      authenticated: true
    });
  }

  async function request(path, options = {}) {
    const method = options.method || 'GET';
    const headers = { Accept: 'application/json' };
    const init = { method, headers, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (options.authenticated) {
      const user = auth.currentUser;
      if (!user) throw makeError({ code: 'auth', error: 'Please sign in again.' }, 401);
      headers.Authorization = 'Bearer ' + await user.getIdToken(false);
    }
    let response;
    try {
      response = await fetch(renderUrl + path, init);
      if (response.status === 401 && options.authenticated && auth.currentUser) {
        headers.Authorization = 'Bearer ' + await auth.currentUser.getIdToken(true);
        response = await fetch(renderUrl + path, init);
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

  async function initialize() {
    if (destroyed) throw makeError({ code: 'destroyed', error: 'The student identity manager has been closed.' });
    if (initialized) return identity;
    if (initPromise) return initPromise;
    initPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) { settled = true; reject(makeError({ code: 'timeout', error: 'Student session initialization timed out. Check your connection.' }, 408)); }
      }, 12000);
      unsubscribeAuth = onAuthStateChanged(auth, async user => {
        try {
          const next = await identityFromUser(user);
          if (signingIn || (user && user.uid === suppressedUid)) {
            if (user && user.uid === suppressedUid) suppressedUid = null;
          } else {
            emit(next);
          }
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            initialized = true;
            resolve(identity);
          }
        } catch (error) {
          emit(null);
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(error);
          }
        }
      }, error => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(error);
        }
      });
    }).finally(() => { initPromise = null; });
    return initPromise;
  }

  async function verifySchoolCode(schoolCode) {
    const code = String(schoolCode || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,24}$/.test(code)) throw makeError({ code: 'invalid_school_code', error: 'Enter a valid school code.' }, 400);
    // Backend contract: this endpoint must look up the existing school record,
    // enforce active-school policy, and return only public verification fields.
    return request('/homework/schools/verify', { method: 'POST', body: { schoolCode: code } });
  }

  async function verifyStudentId(schoolCode, studentId) {
    const code = String(schoolCode || '').trim().toUpperCase();
    const id = String(studentId || '').trim();
    if (!/^[A-Z0-9-]{3,24}$/.test(code)) throw makeError({ code: 'invalid_school_code', error: 'Verify your school code first.' }, 400);
    if (!/^[A-Za-z0-9._-]{2,64}$/.test(id)) throw makeError({ code: 'invalid_student_id', error: 'Enter the Student ID issued by your school.' }, 400);
    // Backend contract: compare with the canonical ID on the existing student
    // document in this school; never create or infer a student record here.
    return request('/homework/students/verify', { method: 'POST', body: { schoolCode: code, studentId: id } });
  }

  async function activateAccount(data) {
    const body = {
      schoolCode: String(data && data.schoolCode || '').trim().toUpperCase(),
      studentId: String(data && data.studentId || '').trim(),
      activationCode: String(data && data.activationCode || '').trim().toUpperCase(),
      password: data && data.password
    };
    if (!body.schoolCode || !body.studentId || !body.activationCode || typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 100) {
      throw makeError({ code: 'invalid_input', error: 'Check your school code, Student ID, activation code and password.' }, 400);
    }
    const result = await request('/homework/student-auth/activate', { method: 'POST', body });
    if (!result.customToken) throw makeError({ code: 'invalid_response', error: 'The activation service returned an invalid response.' }, 502);
    signingIn = true;
    try {
      const signed = await signInWithCustomToken(auth, result.customToken);
      const verified = await identityFromUser(signed.user);
      if (!verified || verified.officialStudentId !== body.studentId) {
        await signOut(auth).catch(() => {});
        throw makeError({ code: 'forbidden', error: 'The activated student identity could not be verified.' }, 403);
      }
      suppressedUid = signed.user.uid;
      emit(verified);
      initialized = true;
      return verified;
    } finally {
      signingIn = false;
    }
  }

  async function signIn(credentials) {
    if (destroyed) throw makeError({ code: 'destroyed', error: 'The student identity manager has been closed.' });
    const schoolCode = String(credentials && credentials.schoolCode || '').trim().toUpperCase();
    const studentLoginId = String(credentials && credentials.studentLoginId || '').trim();
    const password = credentials && credentials.password;
    if (!schoolCode || !studentLoginId || typeof password !== 'string' || !password) {
      throw makeError({ code: 'invalid_input', error: 'Enter your school code, Student ID and password.' }, 400);
    }
    const data = await request('/homework/student-auth/login', {
      method: 'POST', body: { schoolCode, studentLoginId, password }
    });
    if (!data.customToken) throw makeError({ code: 'invalid_response', error: 'The authentication service returned an invalid response.' }, 502);
    signingIn = true;
    try {
      const result = await signInWithCustomToken(auth, data.customToken);
      const verified = await identityFromUser(result.user);
      if (!verified) {
        await signOut(auth).catch(() => {});
        throw makeError({ code: 'forbidden', error: 'The student account could not be verified.' }, 403);
      }
      suppressedUid = result.user.uid;
      emit(verified);
      initialized = true;
      return verified;
    } finally {
      signingIn = false;
    }
  }

  function onIdentityChanged(callback, emitCurrent = true) {
    if (typeof callback !== 'function') throw new TypeError('Identity listener must be a function.');
    listeners.add(callback);
    if (emitCurrent) callback(identity);
    return () => listeners.delete(callback);
  }

  async function refresh() {
    if (!auth.currentUser) { emit(null); throw makeError({ code: 'auth', error: 'Please sign in again.' }, 401); }
    await auth.currentUser.getIdToken(true);
    const next = await identityFromUser(auth.currentUser);
    if (!next) {
      emit(null);
      await signOut(auth).catch(() => {});
      throw makeError({ code: 'forbidden', error: 'Your student session is no longer valid.' }, 403);
    }
    emit(next);
    return next;
  }

  async function signOutStudent() {
    emit(null);
    await signOut(auth);
  }

  function destroy() {
    destroyed = true;
    if (unsubscribeAuth) unsubscribeAuth();
    unsubscribeAuth = null;
    listeners.clear();
    identity = null;
    initialized = false;
  }

  return Object.freeze({
    auth,
    renderUrl,
    initialize,
    verifySchoolCode,
    verifyStudentId,
    activateAccount,
    signIn,
    getIdentity: () => identity,
    getCurrentUser: () => auth.currentUser,
    getIdToken: async (forceRefresh = false) => {
      if (!auth.currentUser) throw makeError({ code: 'auth', error: 'Please sign in again.' }, 401);
      return auth.currentUser.getIdToken(!!forceRefresh);
    },
    isAuthenticated: () => !!auth.currentUser && !!identity,
    isStudent: () => !!identity && identity.role === 'student',
    onIdentityChanged,
    refresh,
    signOut: signOutStudent,
    destroy
  });
}
