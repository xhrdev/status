import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { judgeOakleySignIn } from '#checks/akamai/sbsd.js';

/**
 * The verdict on a finished sign-in. The case that made this a function with
 * tests is the first one: on 2026-10-10 the check failed 12 of 24 scheduled
 * runs reporting "the sign-in did not leave the login page: .../en-us", a URL
 * that satisfies its own success predicate.
 */
describe('judging an oakley sign-in', () => {
  it('passes a landing page with a real session', () => {
    assert.deepEqual(
      judgeOakleySignIn({
        url: 'https://www.oakley.com/en-us',
        userStatus: 'registered|someone',
      }),
      { detail: 'signed in, landed on /en-us', ok: true }
    );
  });

  it('fails when the page is still the login page, and says where', () => {
    const verdict = judgeOakleySignIn({
      url: 'https://www.oakley.com/en-us/login?error=true',
      userStatus: undefined,
    });

    assert.equal(verdict.ok, false);
    assert.match(
      (verdict as { reason: string }).reason,
      /did not leave the login page: https:\/\/www\.oakley\.com\/en-us\/login\?error=true/u
    );
  });

  it('fails while the login POST is still the document', () => {
    const verdict = judgeOakleySignIn({
      url: 'https://www.oakley.com/en-us/j_spring_security_check',
      userStatus: 'anonymous|Guest',
    });

    assert.equal(verdict.ok, false);
  });

  it('fails a guest that was sent on to the homepage', () => {
    // A URL-only check calls this a pass; the cookie is the only thing that
    // can tell it apart.
    const verdict = judgeOakleySignIn({
      url: 'https://www.oakley.com/en-us',
      userStatus: 'anonymous|Guest',
    });

    assert.equal(verdict.ok, false);
    assert.match((verdict as { reason: string }).reason, /still a guest/u);
  });

  it('passes without the cookie, and says it could not confirm', () => {
    // Deliberate: the cookie has been read on a workstation and never from
    // Lambda, so its absence must not turn a real pass red.
    assert.deepEqual(
      judgeOakleySignIn({
        url: 'https://www.oakley.com/en-us',
        userStatus: undefined,
      }),
      {
        detail:
          'signed in, landed on /en-us (no User_Status cookie to confirm the session)',
        ok: true,
      }
    );
  });

  it('never puts the cookie value in a result', () => {
    // After sign-in the value is the customer's identity.
    const secret = 'registered|someone@example.com';
    const verdict = judgeOakleySignIn({
      url: 'https://www.oakley.com/en-us/account',
      userStatus: secret,
    });

    assert.equal(JSON.stringify(verdict).includes(secret), false);
    assert.equal(JSON.stringify(verdict).includes('example.com'), false);
  });

  it('keeps the detail the passing runs already report', () => {
    // BetterStack and the board read this string; a pass must not change shape.
    const verdict = judgeOakleySignIn({
      url: 'https://www.oakley.com/en-us',
      userStatus: 'registered|x',
    });

    assert.equal(verdict.ok && verdict.detail, 'signed in, landed on /en-us');
  });
});
