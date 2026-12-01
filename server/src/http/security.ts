import { Router, type RequestHandler, type RouterOptions } from 'express';
import helmet from 'helmet';
import type { Config } from '../config';
import { sendError } from './errors';

/** One year, the minimum docs/architecture/security.md §4 (downgrade attack) asks for. */
const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * Standard security headers (helmet), docs/architecture/security.md §4.
 *
 * The CSP allows exactly what the built client loads: its own scripts and styles from
 * client/dist, Google Fonts (client/index.html), and the socket on the page's own origin.
 * style-src keeps 'unsafe-inline' because the bundled avatar layer SVGs, inlined into the DOM,
 * carry style attributes (client/src/assets/avatar). Scripts stay 'self' only.
 *
 * HSTS and upgrade-insecure-requests are production only: local and test servers run on
 * plain HTTP, and an HSTS header on localhost would stick in the developer's browser.
 */
export function securityHeaders(cfg: Pick<Config, 'isProduction' | 'corsOrigin'>): RequestHandler {
  // 'self' covers same-origin ws/wss in current browsers; name the wss origin as well for
  // browsers that do not apply 'self' to WebSocket URLs.
  const connectSrc = ["'self'"];
  if (cfg.isProduction) connectSrc.push(cfg.corsOrigin.replace(/^http/, 'ws'));

  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:'],
        connectSrc,
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        ...(cfg.isProduction ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    // Match frame-ancestors 'none' for browsers that only honour X-Frame-Options.
    xFrameOptions: { action: 'deny' },
    strictTransportSecurity: cfg.isProduction ? { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true } : false,
  });
}

/**
 * HTTP → HTTPS redirect (docs/operations/deployment-infrastructure.md, Railway Project Setup).
 * Production only. TLS ends at Railway's edge, which forwards the original scheme in
 * X-Forwarded-Proto; a request that arrived as plain http is sent to the same path on
 * APP_ORIGIN with 308, which keeps the method and body. The target is always APP_ORIGIN, never
 * the request's Host header, so a forged Host cannot turn this into an open redirect.
 *
 * A request without X-Forwarded-Proto (Railway's healthcheck, which calls the app's port
 * directly) passes through. HSTS (above) makes browsers skip the http hop after the first visit.
 */
export function httpsRedirect(cfg: Pick<Config, 'isProduction' | 'corsOrigin'>): RequestHandler {
  return (req, res, next) => {
    if (!cfg.isProduction) return next();
    const forwarded = req.headers['x-forwarded-proto'];
    const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded ?? '').split(',')[0].trim().toLowerCase();
    if (proto !== 'http') return next();
    res.redirect(308, cfg.corsOrigin + req.originalUrl);
  };
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF defence in depth (docs/architecture/security.md §3, "Cross-site request forgery"): every state-changing request must
 * say `Content-Type: application/json`, with or without a body. HTML forms cannot send that
 * type, and a cross-origin fetch that sets it is preflighted, which CORS refuses for any origin
 * but the app's own. Anything else gets 415 UNSUPPORTED_MEDIA_TYPE.
 *
 * Do not mount this on a path: jsonRouter() adds it as the first handler of each state-changing
 * route, so it runs only once a route has matched (unknown paths stay 404, and the 415 is
 * recorded under the real route label) and before authentication (a forged request gets 415).
 */
export const requireJsonContentType: RequestHandler = (req, res, next) => {
  if (!STATE_CHANGING_METHODS.has(req.method)) return next();
  const mediaType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType === 'application/json') return next();
  sendError(res, 415, {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'State-changing requests must use Content-Type: application/json.',
  });
};

const GUARDED_METHODS = ['post', 'put', 'patch', 'delete'] as const;

/**
 * express.Router() whose post/put/patch/delete routes all start with requireJsonContentType.
 * Every API router is built with this; routes/jsonOnly.int.test.ts fails if a state-changing
 * route anywhere under /api/v1 is missing the guard.
 */
export function jsonRouter(options?: RouterOptions): Router {
  const router = Router(options);
  for (const method of GUARDED_METHODS) {
    const register = router[method].bind(router) as (path: unknown, ...handlers: unknown[]) => Router;
    (router as unknown as Record<string, unknown>)[method] = (path: unknown, ...handlers: unknown[]) =>
      register(path, requireJsonContentType, ...handlers);
  }
  return router;
}
