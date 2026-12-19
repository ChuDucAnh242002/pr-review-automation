import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const AUTOMATION = 'ChuDucAnh242002/pr-review-automation';
export const TARGET = 'DiyazY/di-agent';
export const AUTHOR = 'DiyazY';
export const PUBLISHER = 'ChuDucAnh242002';
const STATE_PATH = `repos/${AUTOMATION}/contents/reviews.json`;
const STATE_BRANCH = 'review-state';

export class GitHub {
  constructor(token) {
    if (!token) throw new Error('Required GitHub credential is missing');
    this.token = token;
  }

  async request(endpoint, method = 'GET', body) {
    const response = await fetch(`https://api.github.com/${endpoint}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${endpoint} failed: HTTP ${response.status}`);
    }
    return response.json();
  }

  async pages(endpoint) {
    const values = [];
    for (let page = 1; ; page++) {
      const batch = await this.request(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) throw new Error('GitHub pagination returned a non-array');
      values.push(...batch);
      if (batch.length < 100) return values;
    }
  }
}

export function snapshot(pr) {
  const result = { number: pr.number, head: pr.head?.sha, base: pr.base?.sha };
  if (!Number.isSafeInteger(result.number) || result.number < 1 ||
      !/^[a-f0-9]{40}$/.test(result.head) || !/^[a-f0-9]{40}$/.test(result.base)) {
    throw new Error('Invalid PR number or immutable commit SHA');
  }
  return result;
}

export function key(value) {
  return `${value.number}:${value.head}:${value.base}`;
}

export function marker(value) {
  return `External review snapshot: \`${key(value)}\``;
}

export function eligible(pr) {
  return pr.state === 'open' && pr.draft === false &&
    pr.user?.login?.toLowerCase() === AUTHOR.toLowerCase() &&
    pr.head?.repo?.full_name === TARGET && pr.base?.repo?.full_name === TARGET;
}

export function assertCurrent(pr, expected) {
  if (!eligible(pr) || key(snapshot(pr)) !== key(expected)) {
    throw new Error('PR is stale, closed, draft, fork-backed, or no longer eligible; nothing may be published');
  }
}

export function chooseCandidate(prs, state) {
  return prs.filter(eligible)
    .filter(pr => state.reviewed[pr.number]?.snapshot !== key(snapshot(pr)))
    .sort((left, right) => {
      const lastAttempt = pr => state.attempts[pr.number]?.snapshot === key(snapshot(pr))
        ? Date.parse(state.attempts[pr.number].at) : 0;
      return lastAttempt(left) - lastAttempt(right) || left.number - right.number;
    })[0];
}

export function priorReview(reviews, expected) {
  return reviews.find(review => review.user?.login === PUBLISHER &&
    ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(review.state) &&
    review.commit_id === expected.head && review.body?.includes(marker(expected)));
}

export async function readState(api) {
  const file = await api.request(`${STATE_PATH}?ref=${STATE_BRANCH}`);
  if (file.encoding !== 'base64' || typeof file.sha !== 'string') {
    throw new Error('Review state is unavailable; initialize the review-state branch');
  }
  const state = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  if (state.version !== 1 || !state.reviewed || !state.attempts ||
      typeof state.reviewed !== 'object' || Array.isArray(state.reviewed) ||
      typeof state.attempts !== 'object' || Array.isArray(state.attempts)) {
    throw new Error('Invalid persistent review state');
  }
  for (const attempt of Object.values(state.attempts)) {
    if (typeof attempt.snapshot !== 'string' || !Number.isFinite(Date.parse(attempt.at))) {
      throw new Error('Invalid attempt in persistent review state');
    }
  }
  return { state, sha: file.sha };
}

async function saveState(api, stored, message) {
  await api.request(STATE_PATH, 'PUT', {
    branch: STATE_BRANCH,
    sha: stored.sha,
    message,
    content: Buffer.from(`${JSON.stringify(stored.state, null, 2)}\n`).toString('base64'),
  });
}

async function recordCompleted(api, expected, reviewUrl = null) {
  const stored = await readState(api);
  stored.state.reviewed[expected.number] = {
    snapshot: key(expected), at: new Date().toISOString(), reviewUrl,
  };
  await saveState(api, stored, `Record completed review of ${TARGET}#${expected.number}`);
}

export async function selectReview(api, { dryRun = false, now = new Date().toISOString() } = {}) {
  const stored = await readState(api);
  const prs = await api.pages(`repos/${TARGET}/pulls?state=open`);
  while (true) {
    const selected = chooseCandidate(prs, stored.state);
    if (!selected) return null;
    const expected = snapshot(selected);
    const reviews = await api.pages(`repos/${TARGET}/pulls/${expected.number}/reviews`);
    const existing = priorReview(reviews, expected);
    if (existing) {
      // Reconcile publication that succeeded before a checkpoint/network failure.
      if (!dryRun) await recordCompleted(api, expected, existing.html_url);
      stored.state.reviewed[expected.number] = { snapshot: key(expected) };
      continue;
    }
    if (!dryRun) {
      const latest = await readState(api);
      latest.state.attempts[expected.number] = { snapshot: key(expected), at: now };
      await saveState(api, latest, `Start review attempt for ${TARGET}#${expected.number}`);
    }
    return expected;
  }
}

export function validateOutput(output, expected) {
  if (output.errors?.length || output.rejectedReviewOutputs?.length ||
      output.unclassifiedOutputRejected === true || output.collectorFailureCause ||
      output.collectorEngineErrorType ||
      (output.collectorDriverExitCode !== undefined && output.collectorDriverExitCode !== 0)) {
    throw new Error('Incomplete or rejected agent output; review cannot be published or completed');
  }
  if (!Array.isArray(output.items)) throw new Error('Missing structured agent output');
  const items = output.items;
  const records = items.filter(item => item.type === 'record_review');
  if (records.length !== 1) throw new Error('Exactly one completed-review record is required');
  const record = records[0];
  if (!['clean', 'findings'].includes(record.outcome) ||
      typeof record.summary !== 'string' || record.summary.trim().length < 20) {
    throw new Error('Completed review must include its outcome and validation summary');
  }
  const allowed = new Set(['record_review', 'noop', 'submit_pull_request_review', 'create_pull_request_review_comment']);
  if (items.some(item => !allowed.has(item.type))) {
    throw new Error('Incomplete, failed, or unexpected agent output; review cannot be completed');
  }
  const reviews = items.filter(item => item.type === 'submit_pull_request_review');
  const comments = items.filter(item => item.type === 'create_pull_request_review_comment');
  const noops = items.filter(item => item.type === 'noop');
  if (record.outcome === 'clean') {
    if (reviews.length || comments.length || noops.length !== 1) {
      throw new Error('Clean reviews require one noop and no public review/comments');
    }
  } else if (reviews.length !== 1 || comments.length < 1 || comments.length > 10 || noops.length ||
      reviews[0].event !== 'COMMENT' || typeof reviews[0].body !== 'string' || !reviews[0].body.trim()) {
    throw new Error('Findings require 1-10 inline comments and one non-empty COMMENT review');
  }
  return record;
}

export async function guard(api, expected, output) {
  validateOutput(output, expected);
  const user = await api.request('user');
  if (user.login !== PUBLISHER) throw new Error(`Publishing token must belong to ${PUBLISHER}`);
  assertCurrent(await api.request(`repos/${TARGET}/pulls/${expected.number}`), expected);
  const reviews = await api.pages(`repos/${TARGET}/pulls/${expected.number}/reviews`);
  if (priorReview(reviews, expected)) throw new Error('Snapshot already has a published review; next poll will reconcile it');
  const review = output.items.find(item => item.type === 'submit_pull_request_review');
  if (review && !review.body.includes(marker(expected))) {
    review.body += `\n\n${marker(expected)}`;
  }
}

export async function checkpoint(stateApi, targetApi, expected, output, counts) {
  const record = validateOutput(output, expected);
  if (counts.failed !== '0' || counts.deferred !== '0') {
    throw new Error('Publication failed, was deferred, or has no confirmed processing result');
  }
  assertCurrent(await targetApi.request(`repos/${TARGET}/pulls/${expected.number}`), expected);
  let reviewUrl = null;
  if (record.outcome === 'findings') {
    const reviews = await targetApi.pages(`repos/${TARGET}/pulls/${expected.number}/reviews`);
    const published = priorReview(reviews, expected);
    if (!published) throw new Error('No matching published review was confirmed; not marking this snapshot reviewed');
    reviewUrl = published.html_url;
  }
  await recordCompleted(stateApi, expected, reviewUrl);
  return record;
}

async function main(mode, env) {
  if (env.GITHUB_REPOSITORY !== AUTOMATION) throw new Error('Run only in the configured automation repository');
  if (mode === 'select') {
    const selected = await selectReview(new GitHub(env.GITHUB_TOKEN), { dryRun: env.DRY_RUN === 'true' });
    const values = { found: String(Boolean(selected)), pr_number: selected?.number ?? '', head_sha: selected?.head ?? '', base_sha: selected?.base ?? '' };
    await appendFile(env.GITHUB_OUTPUT, Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(''));
    console.log(selected ? `Selected ${TARGET}#${selected.number}: ${selected.head} against ${selected.base}` : 'No eligible, unreviewed PR snapshots');
    if (env.GITHUB_STEP_SUMMARY) {
      await appendFile(env.GITHUB_STEP_SUMMARY, `## Review discovery\n\n${selected ? `Selected ${TARGET}#${selected.number} at \`${selected.head}\`.` : 'No eligible, unreviewed PR snapshots.'}\n\n${env.DRY_RUN === 'true' ? 'Dry run: no AI invoked, no review posted, and state unchanged.' : 'Discovery complete.'}\n`);
    }
    return;
  }
  const expected = snapshot({ number: Number(env.PR_NUMBER), head: { sha: env.HEAD_SHA }, base: { sha: env.BASE_SHA } });
  const output = JSON.parse(await readFile(env.GH_AW_AGENT_OUTPUT, 'utf8'));
  if (mode === 'guard') {
    await guard(new GitHub(env.REVIEW_GITHUB_TOKEN), expected, output);
    await writeFile(env.GH_AW_AGENT_OUTPUT, JSON.stringify(output));
    console.log('Review output and live PR snapshot validated before publication');
  } else if (mode === 'checkpoint') {
    const record = await checkpoint(new GitHub(env.GITHUB_TOKEN), new GitHub(env.REVIEW_GITHUB_TOKEN), expected, output, {
      failed: env.ITEMS_FAILED, deferred: env.ITEMS_DEFERRED,
    });
    console.log(`Recorded completed ${record.outcome} review: ${key(expected)}\n${record.summary}`);
  } else {
    throw new Error(`Unknown controller mode: ${mode}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
