import { Hono, type Context } from 'hono';
import { ApiError, mapError } from './errors.js';
import { createServerContext, type ServerContext } from './context.js';
import {
  CSP_HEADER,
  isAllowedHostHeader,
  isAllowedOrigin,
  isAuthenticated,
} from './http.js';
import { registerReviewAndMemoryRoutes } from './routes/reviews-memory.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSystemRoutes } from './routes/system.js';
import { serveWebAsset } from './static.js';
import type { ServerOptions } from './types.js';

export interface ServerAppHandle {
  app: Hono;
  ctx: ServerContext;
  token: string;
  close(): Promise<void>;
}

/**
 * Builds the Hono application: security headers, loopback host/origin checks,
 * token->cookie auth, REST/SSE routes and SPA static hosting. The server layer
 * holds no SQL or business storage — it only orchestrates core services.
 */
export async function createServerApp(options: ServerOptions): Promise<ServerAppHandle> {
  const ctx = await createServerContext(options);
  const app = new Hono();

  app.use('*', async (c, next) => {
    let urlHost: string | undefined;
    try {
      urlHost = new URL(c.req.url).host;
    } catch {
      urlHost = undefined;
    }
    const host = c.req.header('host') ?? urlHost;
    if (!isAllowedHostHeader(host)) {
      const mapped = mapError(new ApiError(403, 'invalid_host', '仅允许通过本机回环地址访问服务'));
      c.res = c.json(mapped.envelope, 403);
      return;
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Content-Security-Policy', CSP_HEADER);
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  });

  app.use('/api/*', async (c, next) => {
    const requestUrl = c.req.url;
    const origin = c.req.header('origin');
    if (!isAllowedOrigin(origin, requestUrl)) {
      const mapped = mapError(new ApiError(403, 'invalid_origin', '请求来源不被允许（仅允许本机来源）'));
      c.res = c.json(mapped.envelope, 403);
      return;
    }
    const path = c.req.path;
    if (path === '/api/health' || path === '/api/auth/session') {
      await next();
      return;
    }
    if (!isAuthenticated(c, ctx.token)) {
      const authorization = c.req.header('authorization');
      const cookie = c.req.header('cookie');
      const hasCredentials = authorization !== undefined || cookie !== undefined;
      const mapped = mapError(
        new ApiError(
          401,
          hasCredentials ? 'invalid_auth' : 'unauthorized',
          hasCredentials ? '认证凭据无效，请重新使用一次性 token 登录' : '未认证：请先通过 token 换取会话 cookie',
        ),
      );
      c.res = c.json(mapped.envelope, 401);
      return;
    }
    await next();
  });

  app.onError((error, c: Context) => {
    const mapped = mapError(error);
    if (mapped.status >= 500) {
      // Never log raw error text: it may contain credentials; log only the masked envelope message.
      ctx.logger.error(
        `请求处理失败 ${c.req.method} ${c.req.path}: ${mapped.envelope.error.code} ${mapped.envelope.error.message}`,
      );
    }
    return c.json(mapped.envelope, mapped.status as 400 | 401 | 403 | 404 | 409 | 413 | 422 | 500 | 502);
  });

  registerSystemRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerReviewAndMemoryRoutes(app, ctx);

  app.notFound((c: Context) => {
    if (c.req.path.startsWith('/api/')) {
      const mapped = mapError(new ApiError(404, 'not_found', `接口不存在：${c.req.path}`));
      return c.json(mapped.envelope, 404);
    }
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD') {
      const asset = serveWebAsset(ctx.webDistDir, c.req.path);
      if (asset !== undefined) {
        return asset;
      }
      const hasDist = serveWebAsset(ctx.webDistDir, '/') !== undefined;
      if (!hasDist) {
        return new Response(
          'Web 前端构建产物不存在：请先运行 pnpm --filter @cra2/web build 后重启服务。',
          { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
        );
      }
    }
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  });

  return {
    app,
    ctx,
    token: ctx.token,
    async close() {
      await ctx.close();
    },
  };
}
