// 认证：PBKDF2-SHA256 + 会话表 + HttpOnly Cookie
// 上游用 PHP + phpseclib 做 bcrypt/MFA；自用版砍掉 MFA 与找回密码，
// 迭代次数刻意压低到 20k 以贴合 Workers Free 计划的 CPU 上限。

const ITERATIONS = 20000;
const SESSION_DAYS = 30;

function b64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomToken(bytesLen = 32) {
  const buf = new Uint8Array(bytesLen);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function pbkdf2(password, salt, iterations = ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unb64(salt), iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return b64(bits);
}

export async function hashPassword(password) {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = b64(saltBytes);
  return { hash: await pbkdf2(password, salt), salt };
}

export async function verifyPassword(password, hash, salt) {
  const candidate = await pbkdf2(password, salt);
  // 定长比较，避免时序侧信道
  if (candidate.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}

export async function createSession(env, userid, device = '') {
  const token = randomToken();
  const expires = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  await env.DB.prepare('INSERT INTO session (token, userid, device, expires) VALUES (?, ?, ?, ?)')
    .bind(token, userid, device, expires)
    .run();
  return { token, expires };
}

export function sessionCookie(token, expires) {
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export function clearCookie() {
  return 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const kv of raw.split(';')) {
    const [k, ...rest] = kv.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return '';
}

export async function currentUser(env, request) {
  const token = readCookie(request, 'sid');
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `SELECT u.* FROM session s JOIN user u ON u.userid = s.userid
     WHERE s.token = ? AND s.expires > ?`,
  )
    .bind(token, now)
    .first();
  return row || null;
}

export async function destroySession(env, request) {
  const token = readCookie(request, 'sid');
  if (!token) return;
  await env.DB.prepare('DELETE FROM session WHERE token = ?').bind(token).run();
}

export { randomToken };
