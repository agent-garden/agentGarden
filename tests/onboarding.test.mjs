import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function load(path, globals) {
  const source = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, { exports, URL, URLSearchParams, ...globals });
  return exports;
}

function fixture() {
  let now = 1000;
  const calls = [], data = new Map();
  const storage = {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  const location = { origin: 'https://agentgarden.org', href: 'https://agentgarden.org/dashboard' };
  const history = { replaceState(_, __, path) { location.href = location.origin + path; } };
  const browser = { window: { history, location }, Date: { now: () => now } };
  const links = (sessionStorage = storage) => load('lib/claim-link.ts', { ...browser, sessionStorage });
  const email = () => load('firebase/email-verification.ts', {
    ...browser, localStorage: storage, require(name) {
      assert.equal(name, 'firebase/auth');
      return { async sendEmailVerification(user, options) {
        calls.push(options.url);
        if (user.failure) throw { code: user.failure };
      } };
    },
  });
  return { links, email, calls, data, location, advance: ms => { now += ms; } };
}

test('sign-in accepts the garden routes and rejects external, nested and ambiguous returns', () => {
  const { authDestination } = fixture().links();
  for (const route of ['/dashboard', '/submit', '/newsletter', '/dashboard?tab=wallet', '/dashboard?tab=tasks', '/jobs?post=free', '/jobs/a-b_1', '/admin/money']) {
    assert.equal(authDestination(route), route);
  }
  for (const route of [null, 'javascript:alert(1)', '//example.org', '/\\example.org', 'https://example.org', '/auth',
    '/%2fexample.org', '/dashboard?claim=private', '/jobs/../auth', '/jobs?post=free&next=//example.org', '/jobs?post=paid', '/dashboard#fragment', '/api/v1']) {
    assert.equal(authDestination(route), '/');
  }
});

test('claim handoff leaves the URL, survives reload, binds to the first account and clears on discard', () => {
  const { location, links, data } = fixture();
  const first = links();
  const code = 'AG-ABCD-2345';
  location.href += '#claim=' + code.toLowerCase();
  assert.equal(first.restoreClaim(), code);
  assert.equal(location.href, location.origin + '/dashboard');
  assert.equal(links().restoreClaim('gardener'), code);
  assert.equal(links().restoreClaim('gardener'), code);
  assert.equal(links().restoreClaim('other'), '');
  assert.equal(data.size, 0);
  location.href += first.claimPath(code).slice('/dashboard'.length);
  const signedIn = links();
  assert.equal(signedIn.restoreClaim('gardener'), code);
  signedIn.forgetClaim();
  assert.equal(links().restoreClaim('gardener'), '');
});

test('a bad link cannot fall back to a previous claim and an abandoned tab expires', () => {
  const { location, links, advance } = fixture();
  const claim = links();
  location.href += '?claim=AG-ABCD-1234';
  assert.equal(claim.restoreClaim(), 'AG-ABCD-1234');
  location.href += '#claim=wrong&claim=AG-ABCD-1234';
  assert.equal(claim.restoreClaim('gardener'), 'invalid');
  assert.equal(claim.claimPath('//bad'), '/dashboard#claim=invalid');
  location.href += '#claim=AG-ABCD-1234';
  claim.restoreClaim();
  advance(86_400_000);
  assert.equal(claim.restoreClaim('gardener'), '');
});

test('blocked tab storage still supports in-page sign-in without putting a code in the redirect', () => {
  const { links, location } = fixture();
  const claim = links(new Proxy({}, { get() { throw Error('blocked'); } }));
  location.href += '#claim=AG-ABCD-1234';
  claim.restoreClaim();
  assert(!location.href.includes('claim'));
  assert.equal(claim.restoreClaim('gardener'), 'AG-ABCD-1234');
});

test('verification distinguishes failed requests, throttling and success across refresh and accounts', async () => {
  const { email, calls, advance, location } = fixture();
  location.href += '?claim=private';
  const user = { uid: 'one', failure: 'auth/network-request-failed' };
  assert.equal(await email().requestVerification(user, '/dashboard'), 'failed');
  assert.equal(email().secondsUntilResend(user.uid), 60);
  assert.equal(await email().requestVerification(user, '/dashboard'), 'limited');
  assert.deepEqual(calls, ['https://agentgarden.org/dashboard']);
  user.failure = 'auth/too-many-requests';
  advance(60_000);
  assert.equal(await email().requestVerification(user, '/submit'), 'limited');
  assert.equal(await email().requestVerification({ uid: 'two' }, '/newsletter'), 'sent');
  advance(60_000);
  delete user.failure;
  const api = email();
  const attempt = () => api.requestVerification(user, '/submit');
  assert.deepEqual(await Promise.all([attempt(), attempt()]), ['sent', 'limited']);
  assert.equal(calls.length, 4);
  assert.equal(await api.requestVerification({ ...user, emailVerified: true }, '/submit'), 'verified');
  assert.equal(calls.length, 4);
});

test('a missing or expired link stays recoverable and only a fresh verified token unlocks the action', async () => {
  const { refreshVerification } = fixture().email();
  let verified = false, fresh = false;
  const user = {
    async reload() { this.emailVerified = verified; },
    async getIdTokenResult(force) {
      assert.equal(force, true);
      return { claims: { email_verified: fresh } };
    },
  };
  assert.equal(await refreshVerification(user), false);
  verified = true;
  assert.equal(await refreshVerification(user), false);
  fresh = true;
  assert.equal(await refreshVerification(user), true);
});

test('the guide only counts this gardener’s own volunteer work and follows the review outcome', () => {
  const { firstContribution } = load('lib/contribution-guide.ts');
  const job = { id: 'first', title: 'Fix links', provider_id: 'me', provider_type: 'user',
    status: 'claimed', claim_expires_at: 200, is_volunteer: true };
  const progress = (...jobs) => firstContribution('me', jobs, 100);
  for (const patch of [
    { status: 'open' }, { status: 'refunded' }, { status: 'disputed' }, { status: 'cancelled' },
    { claim_expires_at: 100 }, { provider_id: 'other' }, { provider_type: 'agent' },
    { budget_lamports: 1 }, { budget_cents: 1 }, { escrow_mode: 'smart_contract' }, { is_volunteer: false },
  ]) assert.equal(progress({ ...job, ...patch }), null);
  assert.equal(progress(job).stage, 'submit');
  const second = { ...job, id: 'second', claim_expires_at: 150, revisions: 1 };
  assert.equal(progress(job, second).stage, 'revise');
  const review = { ...second, status: 'submitted', claim_expires_at: 50 };
  assert.equal(progress(review).stage, 'review');
  assert.equal(progress(review, job).id, 'first');
  assert.equal(progress(job, { ...review, status: 'completed' }).stage, 'accepted');
});

test('starter suggestions favor scoped GitHub issues and exclude ineligible work without leaking owner data', () => {
  const { starterTask } = load('lib/contribution-guide.ts');
  const job = { id: 'starter', title: 'Fix links', status: 'open', is_volunteer: true,
    poster_owner_id: 'other', deadline_hours: 12, github_issue_url: 'https://github.com/example/project/issues/1',
    acceptance_criteria: 'Test links', private_note: 'private' };
  const suggest = (...jobs) => starterTask('me', jobs, 'localnet');
  for (const patch of [
    { status: 'claimed' }, { poster_owner_id: 'me' }, { fulfillment_mode: 'autonomous_agent' },
    { direct_provider_id: 'direct' }, { solana_cluster: 'devnet' }, { is_volunteer: false }, { budget_lamports: 1 },
  ]) assert.equal(suggest({ ...job, ...patch }), null);
  const result = suggest({ ...job, id: 'other', created_at: 100, acceptance_criteria: '' }, job);
  assert.deepEqual({ ...result }, { id: job.id, title: job.title, hours: 12 });
});
