import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MergeMethod } from '../../git-host-module.ts';

export type FakePullRequest = {
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefOid: string | null;
  closedAt: string | null;
  approvals: string[];
  checks: { name: string; conclusion: 'SUCCESS' | 'FAILURE' | null }[];
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergeStateStatus: string;
  reviewDecision: string;
};

export type FakeState = {
  signedIn: boolean;
  methods: MergeMethod[];
  rules: unknown[];
  remote: string | null;
  repoUrl: string;
  pullRequests: FakePullRequest[];
  fail: { sub: string; passesFirst: number; stderr: string } | null;
};

export const fakeStateFile = 'state.json';
export const fakeCallsFile = 'calls.jsonl';

export function readFakeState(folder: string): FakeState {
  return JSON.parse(readFileSync(join(folder, fakeStateFile), 'utf8')) as FakeState;
}

export function writeFakeState(folder: string, state: FakeState): void {
  writeFileSync(join(folder, fakeStateFile), JSON.stringify(state, null, 2));
}
