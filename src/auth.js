// 로그인
//  - 학생: 선생님이 만들어 준 개인 계정(아이디 + 비밀번호, users 표)
//  - 선생님(관리자): 아이디 admin + 선생님 비밀번호(TEACHER_PASSWORD 비밀값)
// 로그인하면 서명된 쿠키를 발급한다. 학생은 요청마다 계정이 아직 쓸 수 있는지 확인한다.

import { nowKST } from './dates.js';
import { reserveAttempt, releaseIp, clearFails } from './login-limit.js';

const COOKIE = 'bs_session';
// 활동 없이 이 시간이 지나면 로그아웃. 요청마다 refreshSession으로 다시 늘린다.
export const MAX_AGE = 60 * 60; // 60분
const ADMIN_HASH_KEY = 'admin_password_hash';
// Cloudflare 무료 요금제의 CPU 시간 제한(요청당 10ms) 안에 들도록 반복 횟수를 정했다.
const PBKDF2_ITERATIONS = 10000;

export const ADMIN_ID = 'admin';

/** 선생님 또는 부관리자 학생: 공지, 대본 완료·의견, 아침방송·일정 관리를 할 수 있다. */
export const canManage = user => user?.role === 'teacher' || !!user?.manager;
const TEACHER_NAME = '선생님';

const enc = new TextEncoder();

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body));
  return `${body}.${b64url(sig)}`;
}

async function verify(token, secret) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(sig), enc.encode(body));
  if (!ok) return null;
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
  return payload.exp > Date.now() ? payload : null;
}

/** 길이와 무관하게 같은 시간이 걸리는 비교 */
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', enc.encode(String(v)))));
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;
}

async function checkPassword(password, stored) {
  const [scheme, iter, salt, hash] = String(stored).split('$');
  if (scheme !== 'pbkdf2') return false;
  const actual = await pbkdf2(password, fromB64url(salt), Number(iter));
  return safeEqual(b64url(actual), hash);
}

/** 초등학생이 입력하기 쉬운 4자리 숫자 임시 비밀번호 */
export function tempPassword() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 10000;
  return String(n).padStart(4, '0');
}

function requireSecrets(env) {
  for (const k of ['TEACHER_PASSWORD', 'SESSION_SECRET']) {
    if (!env[k]) throw new Error(`서버 설정 누락: ${k} 비밀값을 넣어 주세요.`);
  }
}

/** 선생님 비밀번호: 사이트에서 바꾼 적 있으면 settings 표의 해시, 아니면 TEACHER_PASSWORD 비밀값 */
async function adminPasswordOk(env, password) {
  let row = null;
  try {
    row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(ADMIN_HASH_KEY).first();
  } catch (err) {
    console.error('선생님 비밀번호 설정 읽기 실패(표가 아직 없으면 비밀값으로 확인)', err);
  }
  return row ? checkPassword(password, row.value) : safeEqual(password, env.TEACHER_PASSWORD);
}

function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${MAX_AGE}`;
}

/**
 * 로그인 성공 시 { user, cookie }, 실패 시 null, 최근 실패가 너무 많으면 { blocked: true }(비밀번호 확인 안 함).
 * ip: CF-Connecting-IP (빈 값이면 주소 기준 제한은 건너뜀)
 */
export async function login(env, loginId, password, ip = '') {
  requireSecrets(env);
  loginId = String(loginId || '').trim().slice(0, 30);
  password = String(password || '');
  if (!loginId || !password) return null;
  // 먼저 적고 센다: 틀리면 이 기록이 그대로 실패 기록이 된다.
  const attempt = await reserveAttempt(env, loginId, ip);
  if (attempt.blocked) return { blocked: true };

  const row = await env.DB.prepare('SELECT * FROM users WHERE login_id = ?').bind(loginId).first();
  let user = null;
  if (row && row.active && await checkPassword(password, row.password_hash)) {
    await env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowKST(), row.id).run();
    user = { uid: row.id, name: row.name, role: 'student', mustChange: !!row.must_change, manager: !!row.manager };
  } else if (loginId.toLowerCase() === ADMIN_ID && await adminPasswordOk(env, password)) {
    user = { name: TEACHER_NAME, role: 'teacher', mustChange: false };
  }
  if (!user) return null;
  await clearFails(env, loginId);
  await releaseIp(env, attempt);
  const token = await sign({ uid: user.uid, name: user.name, role: user.role, exp: Date.now() + MAX_AGE * 1000 }, env.SESSION_SECRET);
  return { user, cookie: sessionCookie(token) };
}

export function logoutCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/**
 * 요청 쿠키에서 로그인 사용자 { uid, name, role, mustChange } 를 꺼낸다. 없으면 null.
 * 학생은 계정이 사용 중지·삭제되었으면 바로 로그아웃된 것으로 본다.
 */
async function sessionPayload(request, env) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  try { return await verify(m[1], env.SESSION_SECRET); } catch { return null; }
}

/** 아직 살아 있는 로그인이면 60분을 다시 채운 쿠키를, 아니면 null */
export async function refreshSession(request, env) {
  const p = await sessionPayload(request, env);
  if (!p) return null;
  return sessionCookie(await sign({ ...p, exp: Date.now() + MAX_AGE * 1000 }, env.SESSION_SECRET));
}

export async function currentUser(request, env) {
  requireSecrets(env);
  const p = await sessionPayload(request, env);
  if (!p) return null;
  if (p.role === 'teacher') return { name: p.name, role: 'teacher', mustChange: false };
  if (!p.uid) return null; // 예전 공용 비밀번호로 만든 로그인
  // SELECT *: manager 칸이 아직 없는 DB에서도 학생 로그인이 깨지지 않게
  const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(p.uid).first();
  if (!row || !row.active) return null;
  return { uid: row.id, name: row.name, role: 'student', mustChange: !!row.must_change, manager: !!row.manager };
}

/** 자기 비밀번호를 바꾼다. 선생님(admin)은 settings 표에 해시로 저장한다. */
export async function changePassword(env, user, current, next) {
  next = String(next || '');
  if (next.length < 4) throw new Error('새 비밀번호는 4글자 이상으로 정해 주세요.');
  if (user.role === 'teacher') {
    if (!await adminPasswordOk(env, String(current || ''))) throw new Error('지금 비밀번호가 맞지 않아요.');
    if (current === next) throw new Error('지금 비밀번호와 다른 비밀번호로 정해 주세요.');
    await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(ADMIN_HASH_KEY, await hashPassword(next)).run();
    return;
  }
  const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.uid).first();
  if (!row || !await checkPassword(String(current || ''), row.password_hash)) throw new Error('지금 비밀번호가 맞지 않아요.');
  if (current === next) throw new Error('지금 비밀번호와 다른 비밀번호로 정해 주세요.');
  await env.DB.prepare('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?')
    .bind(await hashPassword(next), user.uid).run();
}
