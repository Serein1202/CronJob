// 调度入口：单个 Cron Trigger 每分钟唤醒，扫出这一分钟该跑的任务并发执行。
// 上游 chronos 是常驻 C++ 守护进程 + Thrift 多节点；这里一个 Worker 顶掉整层。

import { parseCron, matches } from './cron.js';
import { executeJob, recordResult, notify, STATUS } from './runner.js';

const CONCURRENCY = 6; // 自用规模下足够，同时控制 subrequest 总量

export async function runScheduler(env, now = new Date()) {
  const { results: jobs } = await env.DB.prepare(
    'SELECT * FROM job WHERE enabled = 1 ORDER BY fail_counter DESC, jobid ASC',
  ).all();
  if (!jobs || jobs.length === 0) return { scanned: 0, fired: 0 };

  const due = [];
  for (const job of jobs) {
    let schedule;
    try {
      schedule = parseCron(job.schedule);
    } catch {
      continue; // 表达式损坏的任务直接跳过，避免整轮调度崩掉
    }
    if (matches(schedule, now, job.timezone || 'UTC')) due.push(job);
  }
  if (due.length === 0) return { scanned: jobs.length, fired: 0 };

  const planned = Math.floor(now.getTime() / 1000);
  let fired = 0;
  for (let i = 0; i < due.length; i += CONCURRENCY) {
    const batch = due.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (job) => {
        // 幂等：同一分钟已经落过日志就跳过。
        // Cron Trigger 重试、两次触发重叠、或与"立即执行"撞车时，避免目标被重复请求。
        const done = await env.DB.prepare(
          'SELECT 1 AS hit FROM joblog WHERE jobid = ? AND date_planned = ? LIMIT 1',
        )
          .bind(job.jobid, planned)
          .first();
        if (done) return;

        const result = await executeJob(job);
        const withCounter = await recordResult(env, job, result, planned);
        fired++;
        try {
          if (withCounter.status !== STATUS.OK) {
            const threshold = Math.max(1, job.notify_failure_count || 1);
            if (job.notify_failure && withCounter.failCounter >= threshold) {
              await notify(env, job, withCounter, 'failure');
            }
          } else if (job.notify_success && job.last_fetch > 0 && job.last_status !== STATUS.OK) {
            // 只在"由失败转成功"时通知；首次执行（last_fetch=0）不算恢复
            await notify(env, job, withCounter, 'success');
          }
        } catch {
          /* 通知失败不影响调度 */
        }
      }),
    );
  }
  return { scanned: jobs.length, fired };
}
