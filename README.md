# cronflare

自用版 cron-job.org，跑在 Cloudflare Workers + D1 + 静态资源上。完整保留「定时触发 HTTP 请求」这条核心链路，砍掉原项目的多节点、Thrift、MySQL、PHP 运维复杂度。

## 能力对照（原项目 → 本项目）

| 原项目 | 本项目 | 说明 |
| --- | --- | --- |
| `chronos`（C++ 守护进程，常驻轮询 MySQL） | `src/lib/scheduler.js` + Cron Trigger | 每分钟唤醒一次，扫表匹配到期任务并发执行 |
| `api`（PHP + nginx + php-fpm，约 28.5k 行） | `src/api.js`（单文件 REST） | 认证、任务 CRUD、执行历史、统计 |
| MySQL（`struct_node.sql` 等） | D1（`schema.sql`） | `job` / `joblog` / `user` / `session` / `folder` 五张表 |
| `job_hours` / `job_mdays` / `job_wdays` / `job_minutes` / `job_months` 五张离散表 | `job.schedule`（标准 5 字段 cron） | 运行时展开成集合并按时区匹配 |
| 每用户按天 SQLite 日志 | `joblog` 表（每任务保留最近 200 条） | 避免吃穿 D1 免费额度 |
| `protocol.thrift` 多节点通信 + WAF Validator | 无 | 自用单租户场景不需要 |
| `frontend`（React + webpack，约 14k 行） | `public/` 零构建 SPA | 原生 JS，无 npm、无打包 |
| PHP 版 MFA(TOTP) / 找回密码 / API Key | 无 | 只保留账号密码登录 + HttpOnly 会话 |

## 目录结构

```
cronflare/
├── wrangler.toml           # Worker + D1 + 静态资源 + cron 绑定
├── schema.sql              # D1 建表脚本
├── package.json
├── src/
│   ├── index.js            # 入口：/api/* 走 REST，其余走静态资源；scheduled() 走调度
│   ├── api.js              # 全部 REST 路由
│   └── lib/
│       ├── cron.js         # cron 表达式解析、时区匹配、下次执行时间
│       ├── auth.js         # PBKDF2-SHA256、会话 Cookie
│       ├── runner.js       # 发请求、状态判定、写日志、通知
│       └── scheduler.js    # 每分钟扫表调度
└── public/
    ├── index.html          # 单页控制台
    ├── app.js
    └── style.css
```

## 部署（GitHub → Cloudflare Workers 上线）

> 以下步骤按顺序执行，每一步完成后才可进入下一步。所有命令均在仓库根目录（本仓库为 `CronJob`）下执行。

### 0. 克隆仓库到本地

```bash
git clone https://github.com/Serein1202/CronJob.git
cd CronJob
```

### 1. 安装 Wrangler CLI

```bash
npm install -g wrangler          # 或 npx wrangler
```

### 2. 登录 Cloudflare

```bash
wrangler login                   # 浏览器授权，成功后本地缓存凭证
```

### 3. 创建 D1 数据库并记录 ID

```bash
wrangler d1 create cronflare     # 返回一个 UUID，如 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

**必须手动填写**：将上一步得到的 UUID 填入 `wrangler.toml` 中的 `database_id`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "cronflare"
database_id = "<上一步的 UUID>"     # ← 此处必须是真实 ID，不可留 REPLACE_WITH_YOUR_D1_ID 占位符
```

### 4. 初始化数据库表结构

```bash
wrangler d1 execute cronflare --remote --file=schema.sql
```

### 5. 设置环境变量与 Secret（按需）

| 变量 | 类型 | 用途 | 填写时机 |
| --- | --- | --- | --- |
| `database_id` | 明文 | D1 库标识 | 见第 3 步 |
| `RESEND_API_KEY` | **secret** | Resend 邮件发送密钥 | 需邮件通知时 |
| `MAIL_FROM` | **secret** | 发件人邮箱地址 | 需邮件通知时 |

**Secret 管理**：Resend / Mailgun 等第三方服务的 API Key 不得硬编码在源码或配置文件中，应通过 Wrangler 加密存储：

```bash
wrangler secret put RESEND_API_KEY      # 输入你的 Resend API Key
wrangler secret put MAIL_FROM           # 例如 notify@yourdomain.com
```

> 提示：`wrangler secret put` 会将值加密后存入 Cloudflare 账户，部署时自动注入 Worker 运行时，不会被提交到 Git。如需查看当前已设置的 secret，运行 `wrangler secret list`。

### 6. 部署上线

```bash
wrangler deploy                          # 首次会自动绑定 Cron Trigger 与静态资源
```

部署成功后访问 Worker 域名即可使用：

```text
https://cronflare.<你的子域>.workers.dev
```

### 7. 注册账号并关闭公开注册入口

首次打开页面时，在控制台注册自己的管理员账号。**注册完成后务必关闭公开注册入口**，防止陌生人占用配额：

方法一（推荐）：在 `src/api.js` 的 `/auth/register` 路由处加一层开关，例如：

```js
// src/api.js — register 路由内
const REGISTER_OPEN = false; // true=开放注册，false=仅允许后台创建账号
if (!REGISTER_OPEN) return bad('暂不接受新用户注册', 403);
```

方法二：直接在 Cloudflare 控制台将该 Worker 设为私有（Settings → Access Rules / 限制 IP 白名单）。

### 8. 配置自动部署（可选，推荐）

仓库内置 `.github/workflows/deploy.yml`：推送到 `main` 即自动跑自测并部署，无需本地 wrangler。启用只需配一个 Secret：

1. 生成 API Token：Cloudflare 控制台 → My Profile → API Tokens → Create Token → 选 **Edit Cloudflare Workers** 模板即可（自定义则需 `Account / Workers Scripts / Edit` + `Account / D1 / Edit`）。
2. 仓库 → Settings → Secrets and variables → Actions → New repository secret，名称 **`CLOUDFLARE_API_TOKEN`**，值为上一步的 Token。
3. 之后 `git push origin main` 即自动上线；也可以在 Actions 页面点 **Run workflow** 手动触发。

> 未配置该 Secret 时工作流不会报错，只会打一条 warning 并跳过部署（防止误以为已上线）。
> `wrangler.toml` 里的 `database_id` 与 workflow 里的 `CLOUDFLARE_ACCOUNT_ID` 已在仓库中固定，换账号部署时需同步改这两处。

### 常见报错排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 接口 500 | `database_id` 仍是占位符或未跑 schema.sql。`wrangler d1 list` 确认后执行第 4 步 |
| 页面空白 | `[assets] directory` 未正确指向 public |
| 定时任务不触发 | 检查 Cron Trigger 是否绑定成功 |
| workers.dev 打不开 | 国内网络 DNS 污染，建议绑定自有域名 |

### 直接用 Worker 网址访问（workers.dev）

本项目不走 Pages：静态前端与 `/api/*` 由同一个 Worker 提供，天然同域，所以部署完成即可直接用 Worker 域名访问，不需要再配 API Base URL（`public/app.js` 内所有请求都是相对路径 `/api/...`）。

```text
https://cronflare.<你的子域>.workers.dev     ← 页面和接口都在这个域名下
├── /                  静态 index.html（由 Assets 直接返回）
├── /app.js /style.css 静态资源
└── /api/*             进入 Worker 的 handleApi
```

- `wrangler.toml` 中 `workers_dev = true` 保持开启；首次 `wrangler deploy` 会提示选择或创建 workers.dev 子域。
- 想只用自有域名时，把 `workers_dev` 改成 `false`，再加 `routes` 或 `custom_domain`：控制台 Workers & Pages → 选择 Worker → Settings → Domains & Routes → Add custom domain（域名需托管在同一 Cloudflare 账号，证书自动签发）。

访问排查清单：

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面能开，接口返回 401 | 正常未登录态。先在页面注册/登录；会话 Cookie 为 HttpOnly + SameSite=Lax，要求页面与接口同域，本方案天然满足 |
| 页面能开，接口返回 500 | 多半是 `database_id` 还是占位符，或没跑 `schema.sql`。`wrangler d1 list` 确认库存在后执行 `wrangler d1 execute cronflare --remote --file=schema.sql` |
| 页面 404 或空白 | `deploy` 输出里看是否 `Read N files from the assets directory`；为 0 说明 `[assets] directory` 路径不对 |
| 浏览器打不开 workers.dev | 该域名在国内网络常见 DNS 污染/连接重置，属网络可达性问题，换网络或绑定自有域名 |
| 定时任务不触发 | 控制台里看 Cron Trigger 是否绑定；也可本地 `curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled"` 手动触发一次 |

首次注册完成后，公网环境建议关掉注册入口（见「已知限制」第 6 条），避免陌生人占用配额。

## 本地开发

```bash
wrangler d1 execute cronflare --local --file=schema.sql
wrangler dev            # http://localhost:8787
```

## 功能

- 任务字段：标题、URL、方法、自定义请求头、请求体、Basic 认证、超时、跟随重定向
- 调度：标准 5 字段 cron（`* * * * *`、`*/5 * * * *`、`0 9 * * 1` …），按任务时区解释，最小粒度 1 分钟；兼容 `?`（等价 `*`）、`MON`/`JAN` 缩写、周日写 `0` 或 `7`
- 执行状态：成功 / HTTP 错误 / 超时 / DNS / 连接失败 / 其他，与上游 `protocol.thrift` 的 JobStatus 枚举对齐
- 通知：失败达到阈值时 POST webhook JSON，恢复时可选通知；邮件走 Resend
- 控制台：任务列表、启用开关、立即执行、执行历史、7 日成功率、下次执行时间预览、cron 表达式实时校验

## REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/register` | 注册（邮箱 + 8 位以上密码） |
| POST | `/api/auth/login` | 登录，返回 HttpOnly `sid` Cookie |
| POST | `/api/auth/logout` | 退出 |
| GET | `/api/me` | 当前用户 |
| GET | `/api/jobs` | 任务列表（含 7 日成功/总数） |
| POST | `/api/jobs` | 新建任务 |
| GET/PUT/DELETE | `/api/jobs/:id` | 单任务读 / 改 / 删 |
| POST | `/api/jobs/:id/run` | 立即执行一次并记日志 |
| POST | `/api/jobs/:id/toggle` | 启用 / 停用 |
| GET | `/api/jobs/:id/logs?limit=50` | 执行历史 |
| POST | `/api/preview` | 校验 cron 并返回未来 5 次执行时间 |
| GET | `/api/stats` | 7 日成功 / 失败 / 平均耗时 |

## 已知限制

1. **最小粒度 1 分钟**：受 Cron Triggers 限制，秒级任务无法表达（原项目同样只到分钟）。
2. **无法监控 SSL 证书到期**：Workers 的 `fetch` 不暴露对端证书信息，`notify_ssl_cert_expiry` 功能未实现。
3. **不能请求裸 IP**：Workers 出口要求域名（Cloudflare 会以 1003 拒绝直连 IP）。
4. **PBKDF2 迭代压到 20k**：为贴合 Workers Free 的 10 ms CPU 上限；若升级到 Paid（$5/月），可把 `src/lib/auth.js` 里的 `ITERATIONS` 提到 100000 更安全。
5. **免费版 10 ms CPU 是硬约束**：`next_run` 预览、调度匹配都依赖 `Intl` 做时区换算，冷启动首个请求可能接近上限。若仍偶发 `503 / 1102`（Worker 被内核终止），升级 Workers Paid（30 s CPU）即可彻底消除；本项目所有计算路径已控制在毫秒级。
6. **单租户倾向**：代码支持多用户注册，但没有邀请码/邮箱验证，公网部署时建议先手动注册自己的账号，再在 `api.js` 的注册分支加一层关闭开关。
7. **workers.dev 的可达性**：`*.workers.dev` 在国内网络存在 DNS 污染与连接重置，能否稳定访问取决于网络环境；长期使用建议绑定自有域名（Custom Domain），Worker 侧无需改代码。
8. **本地 D1 依赖 workerd**：部分 Windows 环境下 `d1 execute --local` 会直接 `internal error`，与项目配置无关（换成合法 UUID 复现同样报错），线上 D1 不受影响。

## 自测

`temp/test/` 下的自测脚本无第三方依赖（node:sqlite 充当 D1，本地 HTTP 服务充当被测目标）：

| 脚本 | 覆盖 | 项数 |
| --- | --- | --- |
| `cron.selftest.mjs` | 表达式解析、`?`/缩写/周日 7 兼容、时区匹配、日/周并集、非法输入、跨月跨年、夏令时、连续 nextRun 与性能护栏 | 25 |
| `exec.selftest.mjs` | 200/404/POST/受限头过滤/DNS 失败/超时 | 6 |
| `api.selftest.mjs` | 注册登录登出、未授权拦截、CRUD、手动执行、掩码密码、历史、预览、统计 | 17 |
| `scheduler.selftest.mjs` | 到期筛选、跳过停用与未到期、日志回写 `last_*` | 2 |
*（内容由AI生成，仅供参考）*
