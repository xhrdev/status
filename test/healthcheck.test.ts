import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';

let server: Server;
let requests = 0;
let status = 200;

const url = (): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}/heartbeat`;

before(async () => {
  server = createServer((_req, res) => {
    requests += 1;
    res.writeHead(status).end('');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(() => {
  server.close();
});

const { handler } = await import('#common/healthcheck.js');

describe('healthcheck', () => {
  it('pings the heartbeat', async () => {
    requests = 0;
    status = 200;
    process.env['HEALTHCHECK_URL'] = url();

    assert.deepEqual(await handler(), { ok: true, status: 200 });
    assert.equal(requests, 1);
  });

  it('treats a 503 as maintenance, not a failed canary', async () => {
    requests = 0;
    status = 503;
    process.env['HEALTHCHECK_URL'] = url();

    // The checks already passed by the time this runs; failing here would
    // report an outage we do not have.
    assert.deepEqual(await handler(), { ok: true, status: 503 });
    assert.equal(requests, 1, 'a 503 should not be retried');
  });

  it('retries, then fails, when the heartbeat errors', async () => {
    requests = 0;
    status = 500;
    process.env['HEALTHCHECK_URL'] = url();

    await assert.rejects(async () => handler(), /could not ping the heartbeat/);
    assert.equal(requests, 3);
  });
});
