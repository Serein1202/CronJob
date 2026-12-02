/* cronflare 控制台 · 零依赖前端 */
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { mode: 'login', jobs: [], editing: null };

  async function api(path, options = {}) {
    const res = await fetch('/api' + path, {
      credentials: 'same-origin',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      ...options,
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  const fmtTime = (ts) =>
    ts ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '—';
  const fmtDuration = (ms) => (ms ? `${ms} ms` : '—');

  // ---------- 认证 ----------
  function bindAuth() {
    document.querySelectorAll('.tabs .tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.mode = tab.dataset.mode;
        document.querySelectorAll('.tabs .tab').forEach((t) => t.classList.toggle('active', t === tab));
        $('auth-submit').textContent = state.mode === 'login' ? '登录' : '注册';
        $('auth-error').textContent = '';
      });
    });

    $('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('auth-error').textContent = '';
      const btn = $('auth-submit');
      const label = state.mode === 'login' ? '登录' : '注册';
      btn.disabled = true;
      btn.textContent = label + '中…';
      try {
        await api(state.mode === 'login' ? '/auth/login' : '/auth/register', {
          method: 'POST',
          body: JSON.stringify({ email: $('email').value.trim(), password: $('password').value }),
        });
        $('password').value = '';
        await boot();
      } catch (err) {
        $('auth-error').textContent = err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    });

    $('logout').addEventListener('click', async () => {
      await api('/auth/logout', { method: 'POST' }).catch(() => {});
      setMainError('');
      showAuth('');
    });
  }

  // ---------- 列表 ----------
  function statusBadge(job) {
    const cls = job.last_status === 1 ? 'ok' : job.last_status === 0 ? 'unknown' : 'fail';
    return `<span class="badge ${cls}">${job.status_text || '未执行'}</span>`;
  }

  function renderJobs() {
    const body = $('jobs-body');
    body.innerHTML = '';
    $('jobs-empty').classList.toggle('hidden', state.jobs.length > 0);
    for (const job of state.jobs) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><button class="switch ${job.enabled ? 'on' : ''}" data-act="toggle" title="启用/停用"></button></td>
        <td><div>${escapeHtml(job.title || '(未命名)')}</div><span class="url">${escapeHtml(job.url)}</span></td>
        <td><div>${escapeHtml(job.schedule_desc || job.schedule)}</div>
            <span class="url">${escapeHtml(job.schedule)} · ${escapeHtml(job.timezone)}</span></td>
        <td>${statusBadge(job)}</td>
        <td>${fmtTime(job.last_fetch)}</td>
        <td>${job.enabled ? fmtTime(job.next_run ? new Date(job.next_run).getTime() / 1000 : 0) : '已停用'}</td>
        <td>${job.week_total ? `${job.week_ok}/${job.week_total}` : '—'}</td>
        <td><div class="actions">
          <button data-act="run">立即执行</button>
          <button data-act="history">历史</button>
          <button data-act="edit">编辑</button>
          <button data-act="delete" class="danger">删除</button>
        </div></td>`;
      tr.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', () => handleAction(btn.dataset.act, job));
      });
      body.appendChild(tr);
    }
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  async function handleAction(act, job) {
    try {
      if (act === 'toggle') {
        await api(`/jobs/${job.jobid}/toggle`, { method: 'POST' });
        await loadJobs();
      } else if (act === 'run') {
        toast('正在执行…');
        const { result } = await api(`/jobs/${job.jobid}/run`, { method: 'POST' });
        toast(`执行完成：${result.status_text}（${fmtDuration(result.duration)}）`);
        await loadJobs();
      } else if (act === 'history') {
        await openHistory(job);
      } else if (act === 'edit') {
        openJobForm(job);
      } else if (act === 'delete') {
        if (!confirm(`确认删除任务「${job.title || job.url}」及其历史记录？`)) return;
        await api(`/jobs/${job.jobid}`, { method: 'DELETE' });
        toast('已删除');
        await loadJobs();
      }
    } catch (err) {
      toast(err.message);
    }
  }

  async function loadJobs() {
    const [{ jobs }, { stats }] = await Promise.all([api('/jobs'), api('/stats')]);
    state.jobs = jobs;
    renderJobs();
    const s = stats || {};
    const j = s.jobs || {};
    $('stats').innerHTML = `
      <div class="stat"><b>${j.total || 0}</b><span>任务总数</span></div>
      <div class="stat"><b>${j.enabled || 0}</b><span>启用中</span></div>
      <div class="stat"><b>${s.ok || 0}</b><span>近 7 日成功</span></div>
      <div class="stat"><b>${s.fail || 0}</b><span>近 7 日失败</span></div>
      <div class="stat"><b>${Math.round(s.avg_duration || 0)} ms</b><span>平均耗时</span></div>`;
  }

  function setMainError(msg) {
    const el = $('main-error');
    if (el) el.textContent = msg || '';
  }

  async function refreshJobs() {
    try {
      await loadJobs();
      setMainError('');
    } catch (err) {
      setMainError(`任务列表加载失败：${err.message}${err.status === 503 ? '（Worker 执行超时/资源超限）' : ''}`);
    }
  }

  // ---------- 任务表单 ----------
  function openJobForm(job) {
    state.editing = job || null;
    $('job-modal-title').textContent = job ? '编辑任务' : '新建任务';
    $('job-error').textContent = '';
    $('f-jobid').value = job ? job.jobid : '';
    $('f-title').value = job ? job.title : '';
    $('f-url').value = job ? job.url : '';
    $('f-method').value = job ? job.method : 'GET';
    $('f-timeout').value = job ? job.request_timeout : 30000;
    $('f-follow').checked = job ? !!job.follow_redirects : true;
    $('f-headers').value = job ? job.headers_json || '' : '';
    $('f-body').value = job ? job.body || '' : '';
    $('f-schedule').value = job ? job.schedule : '0 * * * *';
    $('f-timezone').value = job ? job.timezone : 'Asia/Shanghai';
    $('f-auth').checked = !!(job && job.auth_enable);
    $('f-auth-user').value = job ? job.auth_user || '' : '';
    $('f-auth-pass').value = job && job.auth_pass ? job.auth_pass : '';
    $('f-webhook').value = job ? job.notify_webhook || '' : '';
    $('f-notify-failure').checked = !!(job && job.notify_failure);
    $('f-notify-success').checked = !!(job && job.notify_success);
    $('f-fail-count').value = job ? job.notify_failure_count : 3;
    $('f-notify-email').value = job ? job.notify_email || '' : '';
    $('job-modal').classList.remove('hidden');
    previewSchedule();
  }

  let previewTimer = null;
  async function previewSchedule() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      try {
        const { desc, runs } = await api('/preview', {
          method: 'POST',
          body: JSON.stringify({ schedule: $('f-schedule').value, timezone: $('f-timezone').value || 'Asia/Shanghai' }),
        });
        const local = runs.map((r) => new Date(r).toLocaleString('zh-CN', { hour12: false }));
        $('schedule-preview').textContent = `${desc || ''} · 下次执行：${local.join('、') || '无'}`;
      } catch (err) {
        $('schedule-preview').textContent = '表达式无效：' + err.message;
      }
    }, 260);
  }

  function collectForm() {
    const headers = $('f-headers').value.trim();
    if (headers) JSON.parse(headers); // 提前校验 JSON
    const job = {
      title: $('f-title').value.trim(),
      url: $('f-url').value.trim(),
      method: $('f-method').value,
      request_timeout: Number($('f-timeout').value) || 30000,
      follow_redirects: $('f-follow').checked ? 1 : 0,
      headers_json: headers || '{}',
      body: $('f-body').value || null,
      schedule: $('f-schedule').value.trim(),
      timezone: $('f-timezone').value.trim() || 'Asia/Shanghai',
      auth_enable: $('f-auth').checked ? 1 : 0,
      auth_user: $('f-auth-user').value,
      auth_pass: $('f-auth-pass').value,
      notify_webhook: $('f-webhook').value.trim(),
      notify_failure: $('f-notify-failure').checked ? 1 : 0,
      notify_success: $('f-notify-success').checked ? 1 : 0,
      notify_failure_count: Number($('f-fail-count').value) || 1,
      notify_email: $('f-notify-email').value.trim(),
      enabled: state.editing ? state.editing.enabled : 1,
    };
    return job;
  }

  function bindJobForm() {
    $('new-job').addEventListener('click', () => openJobForm(null));
    $('refresh').addEventListener('click', () => refreshJobs());
    $('f-schedule').addEventListener('input', previewSchedule);
    $('f-timezone').addEventListener('input', previewSchedule);

    $('job-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('job-error').textContent = '';
      try {
        const payload = collectForm();
        if (state.editing) {
          await api(`/jobs/${state.editing.jobid}`, { method: 'PUT', body: JSON.stringify(payload) });
        } else {
          await api('/jobs', { method: 'POST', body: JSON.stringify(payload) });
        }
        $('job-modal').classList.add('hidden');
        toast('已保存');
        await loadJobs();
      } catch (err) {
        $('job-error').textContent = err.message;
      }
    });

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => $(btn.dataset.close).classList.add('hidden'));
    });
  }

  // ---------- 历史 ----------
  async function openHistory(job) {
    $('history-title').textContent = `执行历史 · ${job.title || job.url}`;
    const { logs } = await api(`/jobs/${job.jobid}/logs?limit=50`);
    const body = $('history-body');
    body.innerHTML = logs.length
      ? logs
          .map(
            (l) => `<tr>
              <td>${fmtTime(l.date)}</td>
              <td><span class="badge ${l.status === 1 ? 'ok' : 'fail'}">${escapeHtml(l.status_text)}</span></td>
              <td>${l.http_status || '—'}</td>
              <td>${fmtDuration(l.duration)}</td>
              <td>${escapeHtml(l.status === 1 ? '—' : l.status_text)}</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="muted">暂无执行记录</td></tr>';
    $('history-modal').classList.remove('hidden');
  }

  // ---------- 启动 ----------
  function showAuth(message) {
    $('main-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
    $('auth-error').textContent = message || '';
  }

  function showMain() {
    $('auth-view').classList.add('hidden');
    $('main-view').classList.remove('hidden');
  }

  // 只有 401 才是"没登录"；503/500/网络错误必须如实提示，
  // 否则用户会以为是账号问题，被"弹回登录页"反复折磨。
  async function boot() {
    let me;
    try {
      me = await api('/me');
    } catch (err) {
      if (err.status === 401) return showAuth('');
      return showAuth(`服务暂时不可用（${err.status || '网络错误'}）：${err.message}，请稍后重试。`);
    }
    $('who').textContent = me.email;
    showMain();
    await refreshJobs();
  }

  bindAuth();
  bindJobForm();
  boot();
})();
