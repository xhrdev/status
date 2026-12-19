/**
 * The contracts the browser launch depends on. Each section pinned a bug that
 * shipped, so they live here rather than with the live checks — which cannot
 * see them, because locally everything tends to pass.
 */
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';

import {
  isTunnelFailure,
  settledContent,
  sleep,
  watchRequests,
  withTempDir,
} from '#checks/browser.js';

/**
 * Reading the page while it is still navigating took ca-edd red in production
 * on 2026-08-15 while the solve underneath was succeeding — akamai accepted the
 * cookie, then `page.content()` lost a race and the status page called it an
 * outage. The race is intermittent by nature, so it is pinned here rather than
 * left to the live checks to catch on a bad day.
 */
describe('reading a page that is still navigating', () => {
  const navigating = () =>
    new Error(
      'page.content: Unable to retrieve content because the page is navigating and changing the content.'
    );

  const fakePage = (failures: number, html = '<html>ok</html>') => {
    let calls = 0;
    return {
      calls: () => calls,
      content: async () => {
        calls += 1;
        if (calls <= failures) throw navigating();
        return html;
      },
      waitForLoadState: async () => undefined,
    };
  };

  it('returns the content once the page holds still', async () => {
    const page = fakePage(2);

    const html = await settledContent(page, { attempts: 5, pauseMs: 0 });

    assert.equal(html, '<html>ok</html>');
    assert.equal(page.calls(), 3, 'should have retried twice then succeeded');
  });

  it('does not retry a page that was never navigating', async () => {
    const page = fakePage(0);

    await settledContent(page, { attempts: 5, pauseMs: 0 });

    assert.equal(page.calls(), 1);
  });

  it('gives up and reports the real error if it never settles', async () => {
    const page = fakePage(Number.MAX_SAFE_INTEGER);

    await assert.rejects(
      async () => settledContent(page, { attempts: 3, pauseMs: 0 }),
      /page is navigating/
    );
    assert.equal(page.calls(), 3, 'should stop after the attempt budget');
  });
});

/**
 * A server process never exits, so the profile directory every launch creates
 * has to be one that is removed — the leak is slower than a warm lambda
 * container's, but the disk is shared with the solver and the end is the
 * same.
 */
describe('browser temp directory', () => {
  it('points TMPDIR at a fresh directory for the duration of the call', async () => {
    const outer = process.env['TMPDIR'];

    const [seen, dir] = await withTempDir(async () => tmpdir());

    assert.equal(seen, dir, 'the callback should see the fresh directory');
    assert.notEqual(dir, outer);
    assert.equal(process.env['TMPDIR'], outer, 'TMPDIR should be restored');

    await rm(dir, { force: true, recursive: true });
  });

  it('restores TMPDIR even when the launch throws', async () => {
    const outer = process.env['TMPDIR'];

    await assert.rejects(async () =>
      withTempDir(async () => {
        throw new Error('launch failed');
      })
    );

    assert.equal(process.env['TMPDIR'], outer);
  });

  it('gives overlapping entries sibling directories, never nested', async () => {
    // The api serves checks concurrently, so two entries can be live at
    // once. Unserialised, the second read the first's TMPDIR as its base
    // and nested inside it (2026-11-27) — and the first caller's cleanup
    // then removed them both.
    const outer = process.env['TMPDIR'];

    let firstInside!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstInside = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withTempDir(async () => {
      firstInside();
      await firstGate;
      return 'first';
    });
    await firstStarted;

    // The second entry arrives while the first is still inside it — the
    // second check reaching its launch during the first one's.
    const second = withTempDir(async () => tmpdir());
    releaseFirst();

    const [seen2, dir2] = await second;
    const [, dir1] = await first;

    assert.equal(seen2, dir2, 'the second entry should see its own directory');
    assert.equal(
      dir2.startsWith(dir1),
      false,
      'a concurrent entry must not nest inside another one'
    );

    // The first caller cleans up once its browser closes; that must leave
    // the second's directory where it is.
    await rm(dir1, { force: true, recursive: true });

    assert.equal(process.env['TMPDIR'], outer, 'TMPDIR should be restored');

    await rm(dir2, { force: true, recursive: true });
  });

  it('cannot leave TMPDIR pointing at a directory a caller has removed', async () => {
    // The incident's terminal shape: entries overlapped, the outer one
    // finished first and its cleanup removed the tree the inner one's
    // restore pointed back at — after which every launch failed with
    // `mkdtemp ENOENT` until the service was restarted.
    const outer = process.env['TMPDIR'];

    let firstInside!: () => void;
    let releaseFirst!: () => void;
    let secondInside!: () => void;
    let releaseSecond!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstInside = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      secondInside = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const first = withTempDir(async () => {
      firstInside();
      await firstGate;
      return 'first';
    });
    await firstStarted;

    const second = withTempDir(async () => {
      secondInside();
      await secondGate;
      return 'second';
    });

    // Serialised, the second cannot enter until the first has finished —
    // which is the property under test — so proceed on whichever comes
    // first: the second getting in (the old behaviour), or it being kept
    // out past any window in which it could have.
    await Promise.race([secondStarted, sleep(100)]);

    // The outer finishes first, and its caller removes what it owns.
    releaseFirst();
    const [, dir1] = await first;
    await rm(dir1, { force: true, recursive: true });

    releaseSecond();
    const [, dir2] = await second;

    assert.equal(
      process.env['TMPDIR'],
      outer,
      'TMPDIR must not be left pointing at a removed directory'
    );
    assert.equal(
      dir2.startsWith(dir1),
      false,
      'the second directory must not have lived inside the first'
    );

    // And the next launch must still be able to create a directory at all.
    const [seen3, dir3] = await withTempDir(async () => tmpdir());

    assert.equal(seen3, dir3, 'the next entry should see its own directory');
    assert.equal(process.env['TMPDIR'], outer);

    await rm(dir2, { force: true, recursive: true });
    await rm(dir3, { force: true, recursive: true });
  });
});

/**
 * Telling our own egress failing from a check failing.
 *
 * `aircanada` failed a validate run on 2026-10-09 with
 * `page.goto: net::ERR_TUNNEL_CONNECTION_FAILED`, 29 seconds after a deploy,
 * and passed on the next scheduled run with nothing changed. The exclusions
 * are the interesting half: a misconfigured proxy has to stay red, or this
 * stops being a classification and becomes a way to lose failures.
 */
describe('telling an egress tunnel failure from a check failure', () => {
  for (const code of [
    'ERR_TUNNEL_CONNECTION_FAILED',
    'ERR_PROXY_CONNECTION_FAILED',
  ]) {
    it(`treats ${code} as the tunnel`, () => {
      // The real shape, playwright's call log and all.
      const error = new Error(
        `page.goto: net::${code} at https://www.aircanada.com/\nCall log:\n  - navigating`
      );

      assert.equal(isTunnelFailure(error), true);
    });
  }

  for (const code of [
    // Misconfiguration rather than a dropped tunnel.
    'ERR_PROXY_AUTH_UNSUPPORTED',
    'ERR_PROXY_CERTIFICATE_INVALID',
    // A target resetting the connection is a result, not our transport.
    'ERR_CONNECTION_RESET',
  ]) {
    it(`does not excuse ${code}`, () => {
      assert.equal(
        isTunnelFailure(new Error(`page.goto: net::${code}`)),
        false
      );
    });
  }

  it('does not excuse a real check failure', () => {
    assert.equal(
      isTunnelFailure(new Error('no SBSD carrier was answered')),
      false
    );
  });

  it('survives a throw that is not an Error', () => {
    assert.equal(isTunnelFailure(undefined), false);
    assert.equal(isTunnelFailure('net::ERR_TUNNEL_CONNECTION_FAILED'), true);
  });
});

/**
 * What a stalled page was waiting for. Oakley's sign-in failed 85 of 137
 * recorded attempts with the page quiet for ~30s after the login POST, and no
 * log line said which request it was waiting on, because nothing is recorded
 * until a request ends.
 */
describe('watching in-flight requests', () => {
  const fakePage = (): { emit: EventEmitter['emit']; page: never } => {
    const emitter = new EventEmitter();

    return { emit: emitter.emit.bind(emitter), page: emitter as never };
  };
  const request = (url: string, type = 'script'): object => ({
    resourceType: () => type,
    url: () => url,
  });

  it('lists a request that has started and not finished', () => {
    const { emit, page } = fakePage();
    const watch = watchRequests(page);

    emit('request', request('https://www.oakley.com/mktgtg/?id=AW-1&cx=c'));

    const [only] = watch.report();

    assert.equal(only?.path, '/mktgtg/');
    assert.equal(only?.type, 'script');
    assert.ok((only?.ageMs ?? -1) >= 0);
  });

  it('never reports the query string', () => {
    // It can carry session or tag identifiers; the path identifies the request.
    const { emit, page } = fakePage();
    const watch = watchRequests(page);

    emit('request', request('https://x.test/a/b?token=SECRET&id=1'));

    assert.equal(JSON.stringify(watch.report()).includes('SECRET'), false);
  });

  it('forgets a request that finishes or fails', () => {
    const { emit, page } = fakePage();
    const watch = watchRequests(page);
    const done = request('https://x.test/done');
    const failed = request('https://x.test/failed');
    const open = request('https://x.test/open');

    for (const r of [done, failed, open]) emit('request', r);
    emit('requestfinished', done);
    emit('requestfailed', failed);

    assert.deepEqual(
      watch.report().map(({ path }) => path),
      ['/open']
    );
  });

  it('reports the oldest first and honours the limit', async () => {
    const { emit, page } = fakePage();
    const watch = watchRequests(page);

    emit('request', request('https://x.test/first'));
    await new Promise((resolve) => setTimeout(resolve, 15));
    emit('request', request('https://x.test/second'));
    emit('request', request('https://x.test/third'));

    assert.equal(watch.report()[0]?.path, '/first');
    assert.equal(watch.report(2).length, 2);
  });

  it('survives a url it cannot parse', () => {
    const { emit, page } = fakePage();
    const watch = watchRequests(page);

    emit('request', request('not a url'));

    assert.equal(watch.report()[0]?.path, '(unparseable)');
  });
});
