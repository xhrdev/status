import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The gate value is read once at api module load, so it must be set before
// the dynamic import below — `??=` keeps a caller-supplied value.
process.env['STATUS_AUTH'] ??= 'test-auth';

const { serve } = await import('#common/api.js');

const request = (
  path: string,
  headers: Record<string, string> = { 'x-xhr-origin': 'test-auth' },
  method = 'GET'
): ReturnType<typeof serve> => serve({ headers, method, path });

type Response = Awaited<ReturnType<typeof serve>>;

describe('canary api routing', () => {
  it('rejects callers that are not the monitor', async () => {
    const res = await request('/grainger', {});

    assert.equal(res.statusCode, 403);
  });

  it('400s an unknown route, and says what is available', async () => {
    const res = await request('/nope');
    const body = res.body as { routes: string[] };

    assert.equal(res.statusCode, 400);
    assert.ok(body.routes.includes('/grainger'));
  });

  it('advertises every check as a route, akamai included', async () => {
    const { body } = (await request('/nope')) as Response;
    const { routes } = body as unknown as { routes: string[] };

    // Either sensor route can be the single akamai monitor, so both have to be
    // reachable. The sbsd routes are listed for the same reason —
    // `/aircanada` is the one of them that measures the channel on its own,
    // and `/hilton` reports `skipped` anywhere headless. See
    // `src/checks/akamai/sbsd.js`.
    assert.deepEqual(routes.toSorted(), [
      '/aa',
      '/aircanada',
      '/anthropologie',
      // '/bestwestern',
      // '/yelp',
      '/ca-edd',
      '/chewy',
      '/comcast',
      '/github-signup',
      '/grainger',
      '/hc',
      '/hilton',
      '/idealista',
      '/oakley',
      '/saks',
    ]);
  });

  it('tolerates a trailing slash', async () => {
    const res = await request('/nope/');

    assert.equal(res.statusCode, 400);
  });

  // The 403 proves the route RESOLVED — the gate sits between routing and the
  // check — so these pin the two shapes the same build answers without
  // running a check.
  it('routes the caddy-fronted /status/<check> form', async () => {
    const res = await request('/status/grainger', {});

    assert.equal(res.statusCode, 403);
  });

  it('routes the bare /<check> form the same way', async () => {
    const res = await request('/grainger', {});

    assert.equal(res.statusCode, 403);
  });

  it('405s anything but GET', async () => {
    const res = await request('/grainger', undefined, 'POST');

    assert.equal(res.statusCode, 405);
  });
});
