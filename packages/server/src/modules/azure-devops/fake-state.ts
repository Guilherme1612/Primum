import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FakePolicy = { name: string; status: 'queued' | 'running' | 'approved' | 'rejected' | 'broken' | 'notApplicable'; blocking: boolean };

export type FakeAzPullRequest = {
  pullRequestId: number;
  branch: string;
  base: string;
  title: string;
  description: string;
  isDraft: boolean;
  status: 'active' | 'completed' | 'abandoned';
  mergeStatus: string;
  // The commit the host last read; null follows the branch tip on the remote.
  lastMergeSourceCommit: string | null;
  creationDate: string;
  closedDate: string | null;
  reviewers: { uniqueName: string; vote: number }[];
  policies: FakePolicy[];
};

export type FakeAzState = {
  extension: boolean;
  signedIn: boolean;
  // The settings of the "Limit merge types" policy of the base branch; null when it has none.
  mergeType: Record<string, boolean> | null;
  remote: string | null;
  org: string;
  project: string;
  repo: string;
  pullRequests: FakeAzPullRequest[];
  fail: { sub: string; passesFirst: number; stderr: string } | null;
  // A sub-command that answers in a shape the module does not know.
  odd: { sub: string; stdout: string } | null;
};

export const fakeAzIds = { project: '3f1c2b9e-0d4a-4c7e-9a51-6b2d8e7f1a03', repo: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' };
export const fakeAzStateFile = 'state.json';
export const fakeAzCallsFile = 'calls.jsonl';
export const fakeAzInFilesFile = 'in-files.jsonl';

export function readFakeAzState(folder: string): FakeAzState {
  return JSON.parse(readFileSync(join(folder, fakeAzStateFile), 'utf8')) as FakeAzState;
}

export function writeFakeAzState(folder: string, state: FakeAzState): void {
  writeFileSync(join(folder, fakeAzStateFile), JSON.stringify(state, null, 2));
}
