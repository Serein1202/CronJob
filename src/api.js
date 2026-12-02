// REST API：认证 / 任务 CRUD / 历史 / 统计
import {
  hashPassword,
  verifyPassword,
  createSession,
  sessionCookie,
  clearCookie,
  currentUser,
  destroySession,
} from './lib/auth.js';
import { parseCron, nextRun, describe } from './lib/cron.js';
import { executeJob, recordResult, notify, STATUS, STATUS_TEXT } from './lib/runner.js';

const json = (data, init = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...(init.headers || {}) },
  });
const bad = (msg, code = 400) => json({ error: msg }, { status: code });

const JOB_FIELDS = [
  'title',
  'enabled',
  'url',
  'method',
  'headers_json',
  'body',
  'auth_enable',
  'auth_user',
  'auth_pass',
  'request_timeout',
  'follow_redirects',
  'schedule',
  'timezone',
  'notify_failure',
  'notify_success',
  'notify_failure_count',
  'notify_webhook',
  'notify_email',
  'folderid',
];

function publicJob(row) {
  if (!row) return null;
  const timezone = row.timezone || 'Asia/Shanghai';
  let next = null;
  if (row.enabled) {
    try {
      next = nextRun(row.schedule, timezone);
    } catch {
      next = null; // 表达式损坏不应拖垮整个列表
    }
  }
  return {
    ...row,
    auth_pass: row.auth_pass ? '******' : '',
    status_text: STATUS_TEXT[row.last_status] || '',
    schedule_desc: describe(row.schedule),
    next_run: next,
  };
}

function validateUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeInput(body) {
  const out = {};
  for (const key of JOB_FIELDS) {
    if (body[key] === undefined) continue;
    out[key] = body[key];
  }
  if (out.schedule !== undefined) {
    parseCron(out.schedule); // 抛错即由上层捕获返回 400
    out.schedule = String(out.schedule).trim().split(/\s+/).join(' ');
  }
  if (out.headers_json && typeof out.headers_json === 'object') {
    out.headers_json = JSON.stringify(out.headers_json);
  }
  if (out.timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: out.timezone });
    } catch {
      throw new Error('时区非法');
    }
  }
  return out;
}

async function listJobs(env, user) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM job WHERE userid = ? ORDER BY jobid DESC',
  )
    .bind(user.userid)
    .all();
  const { results: logs } = await env.DB.prepare(
    `SELECT l.jobid, SUM(CASE WHEN l.status = 1 THEN 1 ELSE 0 END) AS ok_count,
            COUNT(*) AS total_count
     FROM joblog l JOIN job j ON j.jobid = l.jobid
     WHERE j.userid = ? AND l.date > ? GROUP BY l.jobid`,
  )
    .bind(user.userid, Math.floor(Date.now() / 1000) - 7 * 86400)
    .all();
  const statMap = new Map((logs || []).map((r) => [r.jobid, r]));
  return (results || []).map((row) => {
    const s = statMap.get(row.jobid) || { ok_count: 0, total_count: 0 };
    return { ...publicJob(row), week_ok: s.ok_count, week_total: s.total_count };
  });
}

export async function handleApi(env, request, url) {
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method.toUpperCase();
  const seg = path.split('/').filter(Boolean);

  // ---------- 认证 ----------
  if (path === '/auth/register' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad('邮箱格式不正确');
    if (password.length < 8) return bad('密码至少 8 位');
    const exists = await env.DB.prepare('SELECT userid FROM user WHERE email = ?').bind(email).first();
    if (exists) return bad('该邮箱已注册', 409);
    const { hash, salt } = await hashPassword(password);
    const now = Math.floor(Date.now() / 1000);
    const res = await env.DB.prepare(
      'INSERT INTO user (email, password_hash, salt, created) VALUES (?, ?, ?, ?)',
    )
      .bind(email, hash, salt, now)
      .run();
    const userid = res.meta.last_row_id;
    const { token } = await createSession(env, userid, request.headers.get('User-Agent') || '');
    return json({ ok: true, token, email }, { headers: { 'Set-Cookie': sessionCookie(token) } });
  }

  if (path === '/auth/login' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = await env.DB.prepare('SELECT * FROM user WHERE email = ?').bind(email).first();
    if (!user || !(await verifyPassword(password, user.password_hash, user.salt))) {
      return bad('邮箱或密码错误', 401);
    }
    const { token } = await createSession(env, user.userid, request.headers.get('User-Agent') || '');
    return json({ ok: true, token, email: user.email }, { headers: { 'Set-Cookie': sessionCookie(token) } });
  }

  if (path === '/auth/logout' && method === 'POST') {
    await destroySession(env, request);
    return json({ ok: true }, { headers: { 'Set-Cookie': clearCookie() } });
  }

  // 以下接口都需要登录
  const user = await currentUser(env, request);
  if (!user) return bad('未登录', 401);

  if (path === '/me' && method === 'GET') {
    return json({ userid: user.userid, email: user.email, timezone: user.timezone });
  }

  // ---------- 任务 ----------
  if (path === '/jobs' && method === 'GET') {
    return json({ jobs: await listJobs(env, user) });
  }

  if (path === '/jobs' && method === 'POST') {
    let input;
    try {
      input = normalizeInput(await request.json());
    } catch (e) {
      return bad(e && e.message && e.message.length < 120 ? e.message : '参数不合法');
    }
    if (!validateUrl(input.url)) return bad('URL 必须是 http/https 地址');
    const now = Math.floor(Date.now() / 1000);
    const cols = ['userid', ...Object.keys(input), 'created', 'updated'];
    const vals = [user.userid, ...Object.values(input), now, now];
    const placeholders = cols.map(() => '?').join(', ');
    const res = await env.DB.prepare(`INSERT INTO job (${cols.join(', ')}) VALUES (${placeholders})`)
      .bind(...vals)
      .run();
    const row = await env.DB.prepare('SELECT * FROM job WHERE jobid = ?')
      .bind(res.meta.last_row_id)
      .first();
    return json({ job: publicJob(row) }, { status: 201 });
  }

  if (seg[0] === 'jobs' && seg.length >= 2) {
    const jobid = Number(seg[1]);
    if (!Number.isInteger(jobid)) return bad('任务 ID 非法');
    const job = await env.DB.prepare('SELECT * FROM job WHERE jobid = ? AND userid = ?')
      .bind(jobid, user.userid)
      .first();
    if (!job) return bad('任务不存在', 404);

    if (seg.length === 2 && method === 'GET') return json({ job: publicJob(job) });

    if (seg.length === 2 && method === 'PUT') {
      let input;
      try {
        input = normalizeInput(await request.json());
      } catch (e) {
        return bad(e && e.message && e.message.length < 120 ? e.message : '参数不合法');
      }
      if (input.url !== undefined && !validateUrl(input.url)) return bad('URL 必须是 http/https 地址');
      // 前端回填的掩码、或留空的密码框都表示"不修改"
      if (input.auth_pass === '******' || (input.auth_pass === '' && job.auth_pass)) delete input.auth_pass;
      const keys = Object.keys(input);
      if (keys.length === 0) return bad('没有需要更新的字段');
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      await env.DB.prepare(`UPDATE job SET ${sets}, updated = ? WHERE jobid = ? AND userid = ?`)
        .bind(...Object.values(input), Math.floor(Date.now() / 1000), jobid, user.userid)
        .run();
      const row = await env.DB.prepare('SELECT * FROM job WHERE jobid = ?').bind(jobid).first();
      return json({ job: publicJob(row) });
    }

    if (seg.length === 2 && method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM joblog WHERE jobid = ?').bind(jobid),
        env.DB.prepare('DELETE FROM job WHERE jobid = ? AND userid = ?').bind(jobid, user.userid),
      ]);
      return json({ ok: true });
    }

    if (seg.length === 3 && seg[2] === 'run' && method === 'POST') {
      const result = await executeJob(job);
      const withCounter = await recordResult(env, job, result, Math.floor(Date.now() / 1000));
      // 手动执行同样遵守"失败通知"开关与阈值，避免点一次测试就收到告警
      if (withCounter.status !== STATUS.OK && job.notify_failure) {
        const threshold = Math.max(1, job.notify_failure_count || 1);
        if (withCounter.failCounter >= threshold) {
          await notify(env, job, withCounter, 'failure').catch(() => {});
        }
      }
      return json({
        result: { ...withCounter, status_text: STATUS_TEXT[withCounter.status] || '' },
      });
    }

    if (seg.length === 3 && seg[2] === 'toggle' && method === 'POST') {
      await env.DB.prepare('UPDATE job SET enabled = ?, updated = ? WHERE jobid = ? AND userid = ?')
        .bind(job.enabled ? 0 : 1, Math.floor(Date.now() / 1000), jobid, user.userid)
        .run();
      return json({ ok: true, enabled: !job.enabled });
    }

    if (seg.length === 3 && seg[2] === 'logs' && method === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
      const { results } = await env.DB.prepare(
        'SELECT * FROM joblog WHERE jobid = ? ORDER BY date DESC LIMIT ?',
      )
        .bind(jobid, limit)
        .all();
      return json({
        logs: (results || []).map((l) => ({ ...l, status_text: STATUS_TEXT[l.status] || '' })),
      });
    }
  }

  // ---------- 工具接口 ----------
  if (path === '/preview' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const tz = body.timezone || 'Asia/Shanghai';
    try {
      const schedule = parseCron(body.schedule);
      const runs = [];
      let cursor = new Date();
      for (let i = 0; i < 5; i++) {
        const t = nextRun(schedule.expr, tz, cursor);
        if (!t) break;
        runs.push(t.toISOString());
        cursor = t;
      }
      return json({ ok: true, desc: describe(schedule.expr), runs });
    } catch (e) {
      return bad(e.message || 'cron 表达式非法');
    }
  }

  if (path === '/stats' && method === 'GET') {
    const since = Math.floor(Date.now() / 1000) - 7 * 86400;
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status != 1 THEN 1 ELSE 0 END) AS fail,
              AVG(duration) AS avg_duration
       FROM joblog l JOIN job j ON j.jobid = l.jobid
       WHERE j.userid = ? AND l.date > ?`,
    )
      .bind(user.userid, since)
      .first();
    const jobsRow = await env.DB.prepare(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled FROM job WHERE userid = ?',
    )
      .bind(user.userid)
      .first();
    return json({ stats: { ...row, jobs: jobsRow } });
  }

  return bad('接口不存在', 404);
}
