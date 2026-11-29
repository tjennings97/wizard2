import { requireJsonContentType } from '../http/security';
import { buildServer } from '../server';

/**
 * CSRF guard coverage (docs/architecture/security.md §3): every POST, PUT, PATCH and DELETE
 * route under /api/v1 must start with requireJsonContentType. A router built with plain
 * express.Router() instead of jsonRouter() fails here.
 */

interface Layer {
  handle: { stack?: Layer[] } & ((...args: unknown[]) => unknown);
  route?: { path: string; stack: { method?: string; handle: unknown }[] };
}

function stateChangingRoutes(stack: Layer[], found: { route: string; guarded: boolean }[] = []) {
  for (const layer of stack) {
    if (layer.route) {
      const handlers = layer.route.stack;
      for (const method of new Set(handlers.map((h) => h.method).filter(Boolean))) {
        if (!['post', 'put', 'patch', 'delete'].includes(method!)) continue;
        const first = handlers.find((h) => h.method === method);
        found.push({ route: `${method!.toUpperCase()} ${layer.route.path}`, guarded: first?.handle === requireJsonContentType });
      }
    } else if (Array.isArray(layer.handle.stack)) {
      stateChangingRoutes(layer.handle.stack, found);
    }
  }
  return found;
}

it('guards every state-changing API route with requireJsonContentType', () => {
  const server = buildServer();
  try {
    const appStack = (server.app as unknown as { _router: { stack: Layer[] } })._router.stack;
    const routes = stateChangingRoutes(appStack);
    // Sanity: the walk found the routers (auth, rooms, admin, users, bug reports).
    expect(routes.length).toBeGreaterThanOrEqual(10);
    expect(routes.filter((r) => !r.guarded).map((r) => r.route)).toEqual([]);
  } finally {
    server.rooms.stop();
    server.rooms.games.stop();
    server.detachSocket();
    server.io.close();
  }
});
