import type { RequestHandler } from 'express';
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
    strictTransportSecurity: cfg.isProduction ? { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true } : false,
  });
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF defence in depth (docs/architecture/security.md §8): every state-changing request must
 * say `Content-Type: application/json`, with or without a body. HTML forms cannot send that
 * type, and a cross-origin fetch that sets it is preflighted, which CORS refuses for any origin
 * but the app's own. Anything else gets 415 UNSUPPORTED_MEDIA_TYPE before any route runs.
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
