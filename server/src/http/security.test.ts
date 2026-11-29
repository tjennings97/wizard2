import express from 'express';
import request from 'supertest';
import { jsonRouter, requireJsonContentType, securityHeaders } from './security';

function appFor(isProduction: boolean) {
  const app = express();
  app.use(securityHeaders({ isProduction, corsOrigin: isProduction ? 'https://wizard.example.com' : 'http://localhost:5173' }));
  app.use(requireJsonContentType);
  app.use(express.json());
  app.all('/x', (_req, res) => res.status(200).json({ ok: true }));
  return app;
}

describe('securityHeaders', () => {
  it('sends HSTS for a year with subdomains in production', async () => {
    const res = await request(appFor(true)).get('/x');
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
  });

  it('sends no HSTS outside production', async () => {
    const res = await request(appFor(false)).get('/x');
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });

  it('sends the standard headers', async () => {
    const res = await request(appFor(false)).get('/x');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows the client bundle, Google Fonts and the same-origin socket in its CSP', async () => {
    const csp: string = (await request(appFor(true)).get('/x')).headers['content-security-policy'];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(csp).toContain("font-src 'self' https://fonts.gstatic.com data:");
    expect(csp).toContain("connect-src 'self' wss://wizard.example.com");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('upgrade-insecure-requests');
  });

  it('leaves upgrade-insecure-requests out of the CSP outside production', async () => {
    const csp: string = (await request(appFor(false)).get('/x')).headers['content-security-policy'];
    expect(csp).not.toContain('upgrade-insecure-requests');
    expect(csp).toContain("connect-src 'self'");
  });
});

describe('requireJsonContentType', () => {
  const app = appFor(false);

  it.each(['post', 'put', 'patch', 'delete'] as const)('accepts JSON on %s', async (method) => {
    await request(app)[method]('/x').send({ a: 1 }).expect(200);
  });

  it('accepts a bodyless request that says it is JSON', async () => {
    await request(app).post('/x').set('Content-Type', 'application/json').expect(200);
    await request(app).delete('/x').set('Content-Type', 'Application/JSON; charset=utf-8').expect(200);
  });

  it.each([
    ['form-encoded', 'application/x-www-form-urlencoded', 'a=1'],
    ['multipart', 'multipart/form-data; boundary=x', '--x--'],
    ['text/plain', 'text/plain', '{"a":1}'],
  ])('rejects a %s POST with 415', async (_name, type, body) => {
    const res = await request(app).post('/x').set('Content-Type', type).send(body).expect(415);
    expect(res.body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects a state-changing request with no Content-Type', async () => {
    await request(app).post('/x').expect(415);
    await request(app).delete('/x').expect(415);
  });

  it('lets safe methods through without a Content-Type', async () => {
    await request(app).get('/x').expect(200);
    await request(app).options('/x').expect(200);
  });
});

describe('jsonRouter', () => {
  const router = jsonRouter();
  const ok: express.RequestHandler = (_req, res) => {
    res.status(200).json({ route: _req.route?.path });
  };
  router.get('/r', ok);
  router.post('/r', ok);
  router.put('/r', ok);
  router.patch('/r', ok);
  router.delete('/r', ok);
  const app = express();
  app.use(router);

  it.each(['post', 'put', 'patch', 'delete'] as const)('guards %s routes', async (method) => {
    await request(app)[method]('/r').set('Content-Type', 'text/plain').send('x').expect(415);
    await request(app)[method]('/r').send({}).expect(200);
  });

  it('runs the guard after the route matched, so unknown paths stay 404', async () => {
    await request(app).post('/nope').set('Content-Type', 'text/plain').send('x').expect(404);
  });

  it('leaves GET routes alone', async () => {
    await request(app).get('/r').expect(200);
  });
});
