// 5 字段 cron 表达式解析与时区匹配
// 上游靠 job_minutes/job_hours/job_mdays/job_months/job_wdays 五张表做离散集合匹配，
// 这里用同一思路：把表达式展开成集合，再拿"目标时区的当前时刻"去比对。

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export const FIELD_RANGES = {
  minute: [0, 59],
  hour: [0, 23],
  mday: [1, 31],
  month: [1, 12],
  wday: [0, 6],
};

const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

// Intl.DateTimeFormat 构造很贵（单次上百微秒），按时区缓存复用
const formatterCache = new Map();

function formatterFor(timeZone) {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const options = {
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  };
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' });
  }
  formatterCache.set(timeZone, fmt);
  return fmt;
}

function parseValue(token, names) {
  const t = String(token).trim().toLowerCase();
  if (names && Object.prototype.hasOwnProperty.call(names, t)) return names[t];
  if (!/^\d+$/.test(t)) return NaN;
  return Number(t);
}

function parseField(field, min, max, { names = null, wrap = null } = {}) {
  const out = new Set();
  const add = (v) => out.add(wrap !== null && v === wrap ? 0 : v);
  // '?' 与 '*' 等价（cron-job.org / Quartz 写法都能吃下）
  const raw = String(field ?? '').trim();
  if (raw === '' || raw === '*' || raw === '?') {
    for (let v = min; v <= max; v++) add(v);
    return out;
  }
  for (const chunk of raw.split(',')) {
    const part = chunk.trim();
    if (!part) continue;
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`步长非法: ${part}`);
    let lo;
    let hi;
    if (rangePart === '*' || rangePart === '?') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = parseValue(a, names);
      hi = parseValue(b, names);
    } else {
      lo = parseValue(rangePart, names);
      // "a/step" 视为 a..max 每 step（标准 crontab 语义）
      hi = stepPart === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo > hi || lo < min || hi > max) {
      throw new Error(`字段超出范围 ${min}-${max}: ${part}`);
    }
    for (let v = lo; v <= hi; v += step) add(v);
  }
  if (out.size === 0) throw new Error(`空字段: ${field}`);
  return out;
}

export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron 表达式必须是 5 个字段：分 时 日 月 周');
  const [minute, hour, mday, month, wday] = parts;
  return {
    expr: parts.join(' '),
    minutes: parseField(minute, 0, 59),
    hours: parseField(hour, 0, 23),
    mdays: parseField(mday, 1, 31),
    months: parseField(month, 1, 12, { names: MONTH_NAMES }),
    // 周日允许写 0 或 7（标准 crontab 两种都合法）
    wdays: parseField(wday, 0, 7, { names: WEEKDAY_NAMES, wrap: 7 }),
    mdayStar: mday === '*' || mday === '?',
    wdayStar: wday === '*' || wday === '?',
  };
}

// 把某时间点换算到指定时区，取出各字段
export function zonedParts(date, timeZone) {
  const fmt = formatterFor(timeZone);
  const p = {};
  for (const item of fmt.formatToParts(date)) p[item.type] = item.value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAY_INDEX[p.weekday] ?? 0,
  };
}

// 某一时刻相对 UTC 的偏移量（毫秒）。只用于快速扫描，命中后会再校验一次
function offsetAt(ms, timeZone) {
  const sec = Math.floor(ms / 1000) * 1000;
  const p = zonedParts(new Date(sec), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - sec;
}

// 日/周两个字段同时受限时按标准 cron 取并集
function dayMatches(schedule, day, weekday) {
  const mdayOk = schedule.mdays.has(day);
  const wdayOk = schedule.wdays.has(weekday);
  if (schedule.mdayStar && schedule.wdayStar) return true;
  if (schedule.mdayStar) return wdayOk;
  if (schedule.wdayStar) return mdayOk;
  return mdayOk || wdayOk;
}

// date 是否落在 schedule 的某个触发点上（精确到分钟）
export function matches(schedule, date, timeZone) {
  const p = zonedParts(date, timeZone);
  if (!schedule.minutes.has(p.minute)) return false;
  if (!schedule.hours.has(p.hour)) return false;
  if (!schedule.months.has(p.month)) return false;
  return dayMatches(schedule, p.day, p.weekday);
}

// 从 from 起往后找第一个命中时刻（最多找 366 天）
//
// 关键：按"本地日历"推进，而不是逐分钟调 Intl 换算。
// 实测逐分钟版本在"每月 1 日"这类表达式上要 4.7 秒，会把 Workers 的 CPU 预算
// 直接打穿（免费版 10ms），表现为接口 500/503；现在固定只有 1~2 次 Intl 调用。
function scanNext(schedule, timeZone, cursor) {
  const minutes = [...schedule.minutes].sort((a, b) => a - b);
  const hours = [...schedule.hours].sort((a, b) => a - b);
  const offset = offsetAt(cursor, timeZone);
  const wallCursor = new Date(cursor + offset);
  const y = wallCursor.getUTCFullYear();
  const m = wallCursor.getUTCMonth();
  const d = wallCursor.getUTCDate();
  const curHour = wallCursor.getUTCHours();
  const wallCursorMs = cursor + offset; // 当前时刻的"本地墙钟"（毫秒）
  const hardStop = cursor + 366 * DAY_MS;
  // 只有临近夏令时切换（前后 2 小时内偏移会变）才需要放宽墙钟预筛，
  // 其余情况用 1 分钟窗口即可，避免每分钟任务白扫一小时的候选。
  const nearDst =
    offsetAt(cursor - 2 * HOUR_MS, timeZone) !== offset ||
    offsetAt(cursor + 2 * HOUR_MS, timeZone) !== offset;
  const slack = nearDst ? HOUR_MS : MINUTE_MS;

  const wallOf = (p) => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);

  for (let addDay = 0; addDay <= 366; addDay++) {
    const dayStart = Date.UTC(y, m, d + addDay);
    if (dayStart - offset > hardStop + DAY_MS) return null;
    const dayProbe = new Date(dayStart);
    if (!schedule.months.has(dayProbe.getUTCMonth() + 1)) continue;
    if (!dayMatches(schedule, dayProbe.getUTCDate(), dayProbe.getUTCDay())) continue;

    for (const h of hours) {
      for (const mi of minutes) {
        const wallMs = dayStart + h * HOUR_MS + mi * MINUTE_MS;
        // 纯算术预筛：明显早于"现在"的候选不必做时区换算
        if (wallMs < wallCursorMs - slack) continue;
        let utcMs = wallMs - offset;
        if (utcMs > hardStop + slack) return null;
        // 用真实时区换算校验：偏移变化（夏令时）或该本地时刻不存在时会不相等
        if (wallOf(zonedParts(new Date(utcMs), timeZone)) !== wallMs) {
          const actualOffset = offsetAt(utcMs, timeZone);
          if (actualOffset === offset) continue; // 春季跳变里"不存在"的本地时刻
          utcMs = wallMs - actualOffset; // 用真实偏移纠正这个候选
          if (wallOf(zonedParts(new Date(utcMs), timeZone)) !== wallMs) continue;
        }
        if (utcMs < cursor) {
          // 夏令时回拨时同一墙钟时间会出现两次，检查后一次
          const alt = utcMs + HOUR_MS;
          if (h === curHour && alt >= cursor && wallOf(zonedParts(new Date(alt), timeZone)) === wallMs) {
            return new Date(alt);
          }
          continue;
        }
        return new Date(utcMs);
      }
    }
  }
  return null;
}

// 从 from 起往后找第一个命中时刻（最多找 366 天），用于"下次执行时间"预览
export function nextRun(expr, timeZone, from = new Date()) {
  let schedule;
  try {
    schedule = parseCron(expr);
  } catch {
    return null;
  }
  const base = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  return scanNext(schedule, timeZone, base);
}

export function describe(expr) {
  const s = String(expr || '').trim();
  const presets = {
    '* * * * *': '每分钟',
    '*/5 * * * *': '每 5 分钟',
    '*/10 * * * *': '每 10 分钟',
    '*/15 * * * *': '每 15 分钟',
    '*/30 * * * *': '每 30 分钟',
    '0 * * * *': '每小时整点',
    '0 */6 * * *': '每 6 小时',
    '0 9 * * *': '每天 09:00',
    '0 0 * * *': '每天 00:00',
    '0 9 * * 1': '每周一 09:00',
    '0 9 1 * *': '每月 1 日 09:00',
  };
  return presets[s] || s;
}
