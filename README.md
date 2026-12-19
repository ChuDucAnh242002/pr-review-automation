# External PR review automation

Tool-equipped GitHub Agentic Workflows + Copilot reviews for public,
non-draft, same-repository PRs authored by **DiyazY** in **DiyazY/di-agent**.
No workflow, setup PR, branch change, or webhook is required in that repository.

## How it works

1. [Poll DiyazY PRs](.github/workflows/poll.yml) checks every ten minutes.
   GitHub schedules can be delayed; this is not a real-time guarantee.
2. Deterministic discovery selects one unreviewed head/base snapshot. It uses no
   AI when there is no work. All open eligible PRs are considered, including
   existing and stacked PRs against arbitrary bases.
3. [The reusable agentic workflow](.github/workflows/review-pr.md) checks out the
   exact head with full target history. Copilot reads surrounding code and
   callers and runs focused checks through sandboxed shell tools. Go 1.26.5,
   Python 3.11 and Node.js 24 are provisioned.
4. A separate publisher validates the output, author, open/draft/fork status,
   publishing identity and live head/base, then uses gh-aw's built-in handlers
   to post inline findings, when present, and a single **AI-assisted COMMENT
   review**. A completed review without findings says no actionable issues were
   found and summarizes its checks and limitations.
5. A trusted checkpoint job records successful snapshots, including clean
   reviews, in `reviews.json` on this repository's `review-state` branch.
   Clean reviews are checkpointed only after their public review is confirmed.
   Failed/incomplete reviews are not marked reviewed; failed attempts rotate
   so they do not starve other PRs. Previously recorded clean snapshots are not
   retroactively commented on.

Only one review runs at a time. A backlog can take several polling cycles.
Selection includes base changes, not just new head commits. Obsolete reviews are
rejected before publication rather than cancelling investigations on every poll.
The commit is pinned, but freshness checks and API writes are not atomic.
If publication succeeds but checkpointing fails, discovery reconciles the
snapshot-specific provenance marker from the configured publishing account.

Target code, dependency installation and tests execute only inside the agent
sandbox. Target code never runs in the trusted discovery/publishing jobs. The
agent has no target publication token and cannot merge, approve, request changes,
or push target code. Docker-backed kind environments, real clusters, private
datasets, browsers, and macOS/GPU workloads are not provided; the review must
identify validation limits. No AI reviewer can guarantee complete defect detection.

## Activation

Live operation is **disabled by default**. Add the following repository Actions
secrets using GitHub's UI or the interactive commands below. Never paste tokens
into an issue/chat, commit them, or copy your existing `gh auth login` credential.

| Secret | Purpose |
| --- | --- |
| `COPILOT_GITHUB_TOKEN` | Dedicated fine-grained PAT with account-level **Copilot Requests: read**, owned by the account whose Copilot allowance should be used. |
| `REVIEW_GITHUB_TOKEN` | Dedicated publishing PAT owned by **ChuDucAnh242002**, with permission to read and submit PR reviews in **DiyazY/di-agent**. |

Prefer a fine-grained publishing PAT scoped only to the target, with contents
read and pull requests read/write, **if GitHub allows that repository to be
selected for your account**. Access to another user's repository as a
collaborator can limit fine-grained PAT support. In that case, a dedicated
classic PAT with **`public_repo`** works for public repositories where you
already have sufficient permission. That scope is broader than a single
repository: keep expiration short and revoke it when no longer needed.
This implementation intentionally requires the configured human PAT identity;
GitHub App tokens require adapting the identity check and reconciliation.

The publishing PAT does not need workflow-management permission. It is not used
for Copilot inference or exposed to the target-code agent. Repository state
uses the automation repository's per-job `GITHUB_TOKEN`, not the publishing PAT.
Read-only GitHub tools use the automation job token and public-repository access.

```sh
gh secret set COPILOT_GITHUB_TOKEN --repo ChuDucAnh242002/pr-review-automation
gh secret set REVIEW_GITHUB_TOKEN --repo ChuDucAnh242002/pr-review-automation
```

In Actions, run **Poll DiyazY PRs** with **dry_run=true** first. This checks live
discovery without AI, public comments, or state changes; it does not verify
Copilot inference or publishing-token permissions.

For a one-time live pilot, manually run the same workflow with **dry_run=false**.
This explicitly authorizes one live investigation and possible review
publication, even while `REVIEW_ENABLED=false`. The schedule stays disabled.

After a successful pilot, enable automatic polling with the repository Actions
variable `REVIEW_ENABLED=true`:

```sh
gh api --method POST repos/ChuDucAnh242002/pr-review-automation/actions/variables \
  -f name=REVIEW_ENABLED -f value=true
```

If that variable already exists, use `--method PATCH` with
`.../actions/variables/REVIEW_ENABLED` instead. To stop scheduled live reviews,
set it to `false`; explicit manual live runs remain available. Cancel running
workflow runs separately. The existing local
`pr-reviewer` service is independent and remains disabled.

## Cost controls

- Standard GitHub-hosted runners for this public repository have no compute
  charge. Artifact storage allowances still apply.
- AI inference consumes the Copilot token owner's allowance, shared with their
  other Copilot usage. It is not unlimited or free merely because the repository
  is public.
- The main investigation has a **200 AI-credit** guardrail, **120 turns** and a
  **30-minute** budget. Threat detection has its own **50-credit** guardrail and
  fails closed. One credit represents $0.01 of estimated inference usage.
- Those are framework estimates, not guaranteed final billing limits; routing
  and other overhead may add usage. Budget exhaustion produces an incomplete
  review rather than silently approving it. Retried investigations can consume
  more allowance.
- For no paid AI overage, set your personal **AI credits additional-usage budget
  to $0** and enable **Stop usage when budget limit is reached** in GitHub billing.
  This repository cannot enforce or inspect that account setting.

Inspect actual pilot usage in GitHub billing and `gh aw audit <run-id>` before
leaving broad automation enabled.

## Development

Node.js 22+ is sufficient for the dependency-free controller tests:

```sh
npm test
```

The agentic workflow is compiled with the explicitly selected
[gh-aw v1.4.15 prerelease](https://github.com/github/gh-aw/releases/tag/v1.4.15).
Its generated actions and container dependencies are pinned. With a recent
GitHub CLI:

```sh
gh extension install github/gh-aw --pin v1.4.15
gh aw version
gh aw compile review-pr --actionlint --validate --shellcheck
gh aw lint .github/workflows/poll.yml .github/workflows/test.yml
```

Commit the source Markdown, generated lock YAML, action lock and
`.gitattributes`; do not hand-edit generated files. Changes to trusted controller
scripts affect credential-bearing jobs and should be reviewed accordingly.
The repository and its Actions logs are public; do not add private targets or
sensitive data without revisiting this design.

The separate `review-state` branch is initialized during installation. Missing,
malformed or concurrently changed state fails visibly; it is never treated as
an empty successful review history. Do not remove the branch to reset a single
PR. A failed state write is retried by a later poll.
