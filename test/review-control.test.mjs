import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTHOR, PUBLISHER, TARGET, assertCurrent, checkpoint, chooseCandidate,
  guard, key, marker, readState, selectReview, snapshot, validateOutput,
} from '../scripts/review-control.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const later = 'c'.repeat(40);
const summary = 'Read callers and tests; ran focused validation successfully; external integration remains unverified.';

function pr(number = 1) {
  return {
    number, state: 'open', draft: false, user: { login: AUTHOR },
    head: { sha: head, repo: { full_name: TARGET } },
    base: { sha: base, repo: { full_name: TARGET } },
  };
}

function output(outcome = 'clean', expected = snapshot(pr())) {
  const record = { type: 'record_review', outcome, summary };
  return { items: outcome === 'clean' ? [
    { type: 'submit_pull_request_review', event: 'COMMENT', body: `No actionable issues found. ${summary}` }, record,
  ] : [
    { type: 'create_pull_request_review_comment', path: 'example.go', line: 42, body: '[P2] Concrete regression' },
    { type: 'submit_pull_request_review', event: 'COMMENT', body: `${summary}\n${marker(expected)}` },
    record,
  ] };
}

function published(expected = snapshot(pr())) {
  return {
    user: { login: PUBLISHER }, state: 'COMMENTED', commit_id: expected.head,
    body: marker(expected), html_url: 'https://github.com/DiyazY/di-agent/pull/1#pullrequestreview-1',
  };
}

class FakeGitHub {
  constructor(prs = [pr()]) {
    this.prs = structuredClone(prs);
    this.state = { version: 1, reviewed: {}, attempts: {} };
    this.sha = 0;
    this.writes = [];
    this.reviews = {};
    this.login = PUBLISHER;
  }

  async request(endpoint, method = 'GET', body) {
    if (endpoint === 'user') return { login: this.login };
    if (endpoint.includes('/contents/reviews.json')) {
      if (method === 'PUT') {
        assert.equal(body.sha, String(this.sha), 'state writes must use optimistic concurrency');
        assert.equal(body.branch, 'review-state');
        this.writes.push(body);
        this.state = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
        this.sha++;
        return { content: { sha: String(this.sha) } };
      }
      return {
        sha: String(this.sha), encoding: 'base64',
        content: Buffer.from(JSON.stringify(this.state)).toString('base64'),
      };
    }
    const number = Number(endpoint.match(/\/pulls\/(\d+)$/)?.[1]);
    const value = this.prs.find(item => item.number === number);
    if (!value) throw new Error(`Unexpected API request: ${endpoint}`);
    return structuredClone(value);
  }

  async pages(endpoint) {
    if (endpoint.endsWith('/pulls?state=open')) return structuredClone(this.prs);
    const number = Number(endpoint.match(/\/pulls\/(\d+)\/reviews$/)?.[1]);
    if (!number) throw new Error(`Unexpected paginated request: ${endpoint}`);
    return structuredClone(this.reviews[number] ?? []);
  }
}

test('discovery excludes other authors, drafts and forks while including arbitrary stacked bases', () => {
  const other = pr(1);
  other.user.login = 'someone-else';
  const draft = { ...pr(2), draft: true };
  const fork = pr(3);
  fork.head.repo.full_name = 'someone/di-agent';
  const stacked = pr(4);
  stacked.base.ref = 'train/foundation';
  const state = { reviewed: {}, attempts: {} };
  assert.equal(chooseCandidate([other, draft, fork, stacked], state).number, 4);
});

test('a base change requires review even when the head has not changed', () => {
  const candidate = pr();
  const state = { reviewed: { 1: { snapshot: key(snapshot(candidate)) } }, attempts: {} };
  assert.equal(chooseCandidate([candidate], state), undefined);
  candidate.base.sha = later;
  assert.equal(chooseCandidate([candidate], state).number, 1);
});

test('failed attempts rotate behind unattempted snapshots instead of starving them', () => {
  const state = { reviewed: {}, attempts: { 1: { snapshot: key(snapshot(pr(1))), at: '2026-12-18T10:00:00Z' } } };
  assert.equal(chooseCandidate([pr(1), pr(2)], state).number, 2);
  const updated = pr(1);
  updated.head.sha = later;
  assert.equal(chooseCandidate([updated, pr(2)], state).number, 1);
});

test('dry-run discovery never mutates state', async () => {
  const api = new FakeGitHub();
  assert.deepEqual(await selectReview(api, { dryRun: true }), snapshot(pr()));
  assert.equal(api.writes.length, 0);
});

test('live discovery records an attempt but never marks it completed', async () => {
  const api = new FakeGitHub();
  const selected = await selectReview(api);
  assert.equal(api.state.attempts[1].snapshot, key(selected));
  assert.deepEqual(api.state.reviewed, {});
});

test('discovery reconciles a published review after a failed checkpoint without publishing twice', async () => {
  const api = new FakeGitHub([pr(1), pr(2)]);
  api.reviews[1] = [published()];
  assert.equal((await selectReview(api)).number, 2);
  assert.equal(api.state.reviewed[1].snapshot, key(snapshot(pr(1))));
});

test('a forged marker from another account does not suppress a review', async () => {
  const api = new FakeGitHub();
  api.reviews[1] = [{ ...published(), user: { login: 'someone-else' } }];
  assert.equal((await selectReview(api)).number, 1);
  assert.deepEqual(api.state.reviewed, {});
});

test('publication refuses changed head/base, closed and draft PRs', async () => {
  const expected = snapshot(pr());
  for (const change of [
    value => { value.head.sha = later; },
    value => { value.base.sha = later; },
    value => { value.state = 'closed'; },
    value => { value.draft = true; },
  ]) {
    const value = pr();
    change(value);
    assert.throws(() => assertCurrent(value, expected), /stale/);
    const api = new FakeGitHub([value]);
    await assert.rejects(guard(api, expected, output()), /stale/);
    assert.equal(api.writes.length, 0);
  }
});

test('incomplete or conflicting output cannot be published or checkpointed', () => {
  const expected = snapshot(pr());
  const incomplete = output();
  incomplete.items.push({ type: 'report_incomplete', reason: 'Deadline reached' });
  assert.throws(() => validateOutput(incomplete, expected), /Incomplete/);
  const mixed = output();
  mixed.items.unshift(output('findings').items[0]);
  assert.throws(() => validateOutput(mixed, expected), /cannot include inline findings/);
  const noReview = output();
  noReview.items.shift();
  assert.throws(() => validateOutput(noReview, expected), /one non-empty COMMENT/);
  assert.throws(() => validateOutput({ items: [] }, expected), /Exactly one/);
});

test('publication refuses approval events, empty review bodies, duplicate records and empty inline findings', () => {
  const expected = snapshot(pr());
  const approval = output('findings');
  approval.items[1].event = 'APPROVE';
  assert.throws(() => validateOutput(approval, expected), /COMMENT/);
  const empty = output('findings');
  empty.items[1].body = ' ';
  assert.throws(() => validateOutput(empty, expected), /non-empty/);
  const duplicate = output();
  duplicate.items.push(duplicate.items[1]);
  assert.throws(() => validateOutput(duplicate, expected), /Exactly one/);
  const noInline = output('findings');
  noInline.items.shift();
  assert.throws(() => validateOutput(noInline, expected), /inline comments/);
  const cleanApproval = output();
  cleanApproval.items[0].event = 'APPROVE';
  assert.throws(() => validateOutput(cleanApproval, expected), /COMMENT/);
});

test('trusted publication guard adds provenance to agent reviews without duplicating an existing marker', async () => {
  const expected = snapshot(pr());
  const api = new FakeGitHub();
  const result = output('findings');
  result.items[1].body = summary;
  await guard(api, expected, result);
  assert.equal(result.items[1].body, `${summary}\n\n${marker(expected)}`);
  await guard(api, expected, result);
  assert.equal(result.items[1].body, `${summary}\n\n${marker(expected)}`);
});

test('collector failures and rejected output cannot hide behind otherwise complete findings', () => {
  for (const metadata of [
    { errors: ['Rejected tool arguments'] },
    { rejectedReviewOutputs: [{ type: 'create_pull_request_review_comment' }] },
    { unclassifiedOutputRejected: true },
    { collectorFailureCause: 'agent_failed' },
    { collectorDriverExitCode: 1 },
    { collectorEngineErrorType: 'budget_exhausted' },
  ]) {
    assert.throws(() => validateOutput({ ...output('findings'), ...metadata }, snapshot(pr())), /Incomplete/);
  }
});

test('publisher identity and duplicate review are checked before any side effect', async () => {
  const api = new FakeGitHub();
  api.login = 'wrong-account';
  await assert.rejects(guard(api, snapshot(pr()), output()), /must belong/);
  api.login = PUBLISHER;
  api.reviews[1] = [published()];
  await assert.rejects(guard(api, snapshot(pr()), output('findings')), /already has/);
  assert.equal(api.writes.length, 0);
});

test('failed, deferred or unconfirmed publication is not checkpointed', async () => {
  for (const counts of [{ failed: '1', deferred: '0' }, { failed: '0', deferred: '1' }, {}]) {
    const api = new FakeGitHub();
    await assert.rejects(checkpoint(api, api, snapshot(pr()), output(), counts), /Publication failed/);
    assert.equal(api.writes.length, 0);
  }
});

test('findings are checkpointed only after a matching review is confirmed on GitHub', async () => {
  const api = new FakeGitHub();
  const counts = { failed: '0', deferred: '0' };
  await assert.rejects(checkpoint(api, api, snapshot(pr()), output('findings'), counts), /No matching published/);
  assert.equal(api.writes.length, 0);
  api.reviews[1] = [published()];
  await checkpoint(api, api, snapshot(pr()), output('findings'), counts);
  assert.equal(api.state.reviewed[1].reviewUrl, published().html_url);
});

test('clean reviews are recorded only after a matching public review is confirmed', async () => {
  const api = new FakeGitHub();
  await assert.rejects(checkpoint(api, api, snapshot(pr()), output(), { failed: '0', deferred: '0' }), /No matching published/);
  assert.equal(api.writes.length, 0);
  api.reviews[1] = [published()];
  await checkpoint(api, api, snapshot(pr()), output(), { failed: '0', deferred: '0' });
  assert.equal(api.state.reviewed[1].reviewUrl, published().html_url);
  assert.equal(await selectReview(api), null);
});

test('invalid persistent state and API errors fail visibly rather than becoming clean results', async () => {
  const api = new FakeGitHub();
  api.state.attempts[1] = { snapshot: 'bad', at: 'not-a-date' };
  await assert.rejects(readState(api), /Invalid attempt/);
  await assert.rejects(selectReview({ request: async () => { throw new Error('HTTP 403'); } }), /HTTP 403/);
});
