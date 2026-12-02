// Worker 入口：/api/* 走 REST，其余交给静态资源（零构建前端），cron 触发走调度器
import { handleApi } from './api.js';
import { runScheduler } from './lib/scheduler.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(env, request, url);
      } catch (err) {
        const message = String(err && err.message ? err.message : err);
        // 打到 wrangler tail / 控制台日志，便于定位真正的 500
        console.error('api_error', request.method, url.pathname, message, err && err.stack ? err.stack : '');
        return new Response(JSON.stringify({ error: message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    const now = new Date(controller.scheduledTime || Date.now());
    ctx.waitUntil(
      runScheduler(env, now).catch((err) => console.error('scheduler failed', err)),
    );
  },
};
