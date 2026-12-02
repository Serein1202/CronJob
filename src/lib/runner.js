// 任务执行：发请求、判定状态、落日志、触发通知
// 状态枚举与上游 protocol.thrift 的 JobStatus 对齐
export const STATUS = {
  UNKNOWN: 0,
  OK: 1,
  DNS: 2,
  CONNECT: 3,
  HTTP_ERROR: 4,
  TIMEOUT: 5,
  TOO_LARGE: 6,
  INVALID_URL: 7,
  INTERNAL: 8,
  OTHERS: 9,
};

export const STATUS_TEXT = {
  0: '未执行',
  1: '成功',
  2: 'DNS 解析失败',
  3: '连接失败',
  4: 'HTTP 错误',
  5: '超时',
  6: '响应过大',
  7: 'URL 非法',
  8: '内部错误',
  9: '其他错误',
};

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
]);

function classifyError(err) {
  const msg = String((err && err.message) || err || '');
  if (/timeout|aborted/i.test(msg)) return { status: STATUS.TIMEOUT, text: '请求超时' };
  if (/dns|resolve|not found.*host/i.test(msg)) return { status: STATUS.DNS, text: 'DNS 解析失败' };
  if (/connect|econnrefused|network/i.test(msg)) return { status: STATUS.CONNECT, text: '连接失败' };
  if (/invalid url/i.test(msg)) return { status: STATUS.INVALID_URL, text: 'URL 非法' };
  return { status: STATUS.OTHERS, text: msg.slice(0, 300) || '未知错误' };
}

function buildHeaders(job) {
  let userHeaders = {};
  try {
    userHeaders = JSON.parse(job.headers_json || '{}');
  } catch {
    userHeaders = {};
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(userHeaders)) {
    if (!k || FORBIDDEN_HEADERS.has(String(k).toLowerCase())) continue;
    headers.set(k, String(v));
  }
  if (job.auth_enable && job.auth_user) {
    headers.set('Authorization', 'Basic ' + btoa(`${job.auth_user}:${job.auth_pass || ''}`));
  }
  return headers;
}

// 执行一次任务，返回 { status, httpStatus, duration, text }
export async function executeJob(job) {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = Math.max(1000, Math.min(Number(job.request_timeout) || 30000, 30000));
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const method = String(job.method || 'GET').toUpperCase();
    const init = {
      method,
      headers: buildHeaders(job),
      redirect: job.follow_redirects ? 'follow' : 'manual',
      signal: controller.signal,
    };
    if (!['GET', 'HEAD'].includes(method) && job.body) init.body = job.body;
    const res = await fetch(job.url, init);
    // 只读极少字节，避免把大响应体拖进 CPU 预算
    if (res.body) {
      try {
        await res.body.cancel();
      } catch {
        /* ignore */
      }
    }
    const duration = Date.now() - started;
    const ok = res.status >= 200 && res.status < 400;
    return {
      status: ok ? STATUS.OK : STATUS.HTTP_ERROR,
      httpStatus: res.status,
      duration,
      text: ok ? 'HTTP ' + res.status : `HTTP ${res.status} ${res.statusText || ''}`.trim(),
    };
  } catch (err) {
    const duration = Date.now() - started;
    const { status, text } = classifyError(err);
    return { status, httpStatus: 0, duration, text };
  } finally {
    clearTimeout(timer);
  }
}

// 写一条执行日志，并同步 job 的 last_* 与失败计数
export async function recordResult(env, job, result, plannedAt = 0) {
  const now = Math.floor(Date.now() / 1000);
  const ok = result.status === STATUS.OK;
  const failCounter = ok ? 0 : (job.fail_counter || 0) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO joblog (jobid, date, date_planned, duration, status, http_status, status_text, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(job.jobid, now, plannedAt, result.duration, result.status, result.httpStatus, result.text, now),
    env.DB.prepare(
      `UPDATE job SET last_status = ?, last_fetch = ?, last_duration = ?, last_http_status = ?,
         last_error = ?, fail_counter = ?, updated = ? WHERE jobid = ?`,
    ).bind(result.status, now, result.duration, result.httpStatus, ok ? '' : result.text, failCounter, now, job.jobid),
  ]);
  // 每任务只保留最近 200 条，防止 D1 免费额度被日志吃光
  await env.DB.prepare(
    `DELETE FROM joblog WHERE jobid = ? AND logid NOT IN
       (SELECT logid FROM joblog WHERE jobid = ? ORDER BY date DESC LIMIT 200)`,
  )
    .bind(job.jobid, job.jobid)
    .run();

  return { ...result, failCounter };
}

// 通知：webhook（必选能力）+ 邮件（可选，需 RESEND_API_KEY）
export async function notify(env, job, result, kind) {
  const payload = {
    event: kind, // failure | success
    jobid: job.jobid,
    title: job.title || job.url,
    url: job.url,
    status: result.status,
    status_text: result.text,
    http_status: result.httpStatus,
    duration_ms: result.duration,
    fail_count: result.failCounter ?? job.fail_counter,
    at: new Date().toISOString(),
  };
  const tasks = [];
  if (job.notify_webhook) {
    tasks.push(
      fetch(job.notify_webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {}),
    );
  }
  if (kind === 'failure' && job.notify_email && env.RESEND_API_KEY) {
    tasks.push(
      fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.MAIL_FROM || 'cronflare@example.com',
          to: job.notify_email,
          subject: `[cronflare] 任务失败：${job.title || job.url}`,
          text: `任务：${job.title || ''}\nURL：${job.url}\n状态：${result.text}\n连续失败：${result.failCounter} 次\n时间：${payload.at}`,
        }),
      }).catch(() => {}),
    );
  }
  if (tasks.length) await Promise.all(tasks);
}
