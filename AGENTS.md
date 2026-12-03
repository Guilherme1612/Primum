# Agents in this repo

`npm run verify` runs every check: the type check and seam check, the unit tests (Vitest and cargo), and the window tests (Playwright, about 5 minutes). The pre-push hook runs it on every push, and the release workflow runs it on every version tag. `npm install` turns the hook on.

## Rules and what enforces them

| Rule | Enforced by |
| --- | --- |
| Push only a commit that passed every check. | `.githooks/pre-push` runs `scripts/pre-push.ts`, which refuses the push on any failure. It runs `npm run verify` unless the stamp that `scripts/verify.ts` wrote after a green run names HEAD's tree. `.github/workflows/release.yml` runs the same command on a tag. |
| Push only HEAD, from a clean working tree, so the checks test what is pushed. | `scripts/pre-push.ts` refuses a push of another commit and a push with uncommitted or untracked files. |
| Every test runs. No `.only`, no retries. | `allowOnly: false` in `vitest.config.ts`; `forbidOnly: true` and `retries: 0` in `packages/window/playwright.config.ts`. |
| Never skip the hook (`git push --no-verify`). | Not enforced. The operator sees the push command in a permission dialog. |
| A test that fails once is a bug: reproduce it and fix the cause before the push. Do not rerun it until it passes. | Not enforced. The gate blocks the push until the run is green. |
| Never write the verify stamp by hand (`.git/primum-verified`). | Not enforced. |
| Report a failed or unrun check to the operator before you commit or push. | Not enforced. |
| Keep run logs and evidence in `.scratch/`, not in a temp folder. Claude Code clears its temp folders. | Not enforced. |
