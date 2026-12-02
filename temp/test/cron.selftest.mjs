// cron 表达式自测：解析、时区匹配、夏令时、连续 nextRun
// 运行：node temp/test/cron.selftest.mjs
import { parseCron, matches, nextRun, zonedParts } from '../../src/lib/cron.js';

let pass = 0;
const fail = [];
function ok(name, cond, extra = '') {
  if (cond) pass++;
  else fail.push(name + (extra ? ` → ${extra}` : ''));
}
const iso = (d) => (d ? d.toISOString() : null);

// 1. 基本解析
ok('通配符展开', parseCron('* * * * *').minutes.size === 60);
ok('步长展开', [...parseCron('*/15 * * * *').minutes].join(',') === '0,15,30,45');
ok('区间 + 单值', [...parseCron('0 9-11,23 * * *').hours].join(',') === '9,10,11,23');

// 2. 兼容性：周日 7、'?'、英文缩写
ok('周日写成 7', parseCron('0 9 * * 7').wdays.has(0));
ok("'?' 等价 '*'", parseCron('0 9 ? * *').mdays.size === 31);
ok('星期缩写 MON', parseCron('0 9 * * MON').wdays.has(1));
ok('月份缩写 JAN', parseCron('0 9 1 JAN *').months.has(1));

// 3. 非法输入
for (const expr of ['60 * * * *', '*/0 * * * *', '0 9 * * XYZ', '0 9 32 * *', '0 9 * *']) {
  let threw = false;
  try {
    parseCron(expr);
  } catch {
    threw = true;
  }
  ok(`拒绝非法表达式 ${expr}`, threw);
}

// 4. 时区匹配（同一 UTC 时刻在上海是次日 08:00）
const t = new Date('2026-12-02T00:00:00Z');
ok('UTC 午夜', zonedParts(t, 'UTC').hour === 0);
ok('上海 +8', zonedParts(t, 'Asia/Shanghai').hour === 8);
ok('上海命中 0 8 * * *', matches(parseCron('0 8 * * *'), t, 'Asia/Shanghai'));
ok('UTC 不命中 0 8 * * *', !matches(parseCron('0 8 * * *'), t, 'UTC'));

// 5. 日 / 周同时受限时取并集（1 号 或 周一）
const union = parseCron('0 9 1 * 1');
ok('并集-每月 1 日', matches(union, new Date('2026-12-01T09:00:00Z'), 'UTC'));
ok('并集-周一', matches(union, new Date('2026-12-07T09:00:00Z'), 'UTC'));
ok('并集-都不满足', !matches(union, new Date('2026-12-02T09:00:00Z'), 'UTC'));

// 6. 连续 nextRun 严格递增且间隔正确
let cursor = new Date('2026-12-02T06:17:35Z');
const runs = [];
for (let i = 0; i < 5; i++) {
  cursor = nextRun('*/15 * * * *', 'Asia/Shanghai', cursor);
  runs.push(cursor.getTime());
}
ok('连续 nextRun 递增', runs.every((v, i) => i === 0 || v > runs[i - 1]));
ok('*/15 间隔 15 分钟', runs[1] - runs[0] === 15 * 60000, String(runs[1] - runs[0]));

// 7. 跨月 / 跨年
ok('每月 1 日', iso(nextRun('0 9 1 * *', 'Asia/Shanghai', new Date('2026-12-02T06:17:35Z'))) === '2027-01-01T01:00:00.000Z');
ok('2 月 29 日跳到闰年', iso(nextRun('0 0 29 2 *', 'UTC', new Date('2027-03-01T00:00:00Z'))) === '2028-02-29T00:00:00.000Z');

// 8. 夏令时：纽约 2026-03-08 02:30 这一本地时刻不存在，应跳到次日
ok(
  '春季跳变跳过不存在的时刻',
  iso(nextRun('30 2 * * *', 'America/New_York', new Date('2026-03-08T05:00:00Z'))) === '2026-03-09T06:30:00.000Z',
  iso(nextRun('30 2 * * *', 'America/New_York', new Date('2026-03-08T05:00:00Z'))),
);

// 9. 性能护栏：每月表达式曾因逐分钟扫描耗时 4.7 秒
const t0 = performance.now();
for (let i = 0; i < 10; i++) nextRun('0 9 1 * *', 'Asia/Shanghai', new Date(Date.now() + i * 3600000));
const cost = (performance.now() - t0) / 10;
ok('每月表达式 < 20ms/次', cost < 20, cost.toFixed(2) + 'ms');

if (fail.length) {
  console.error(`\n✗ ${fail.length} 项失败 / 共 ${pass + fail.length} 项`);
  for (const f of fail) console.error('  - ' + f);
  process.exit(1);
}
console.log(`✓ 全部 ${pass} 项断言通过（每月表达式 ${cost.toFixed(2)}ms/次）`);
