import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { primumHome } from '../src/home.ts';
import { claimRunFile, writeRunFile } from '../src/run-file.ts';
import { storeCopyPath } from '../src/store.ts';

// Stands in for a server of a newer store layout that is slow to start. It takes the home,
// copies the store and changes its layout as such a server does, writes its run file only
// after the update watcher stopped waiting for an answer, and never answers.

const runFileAfterMs = 10_000;
const home = primumHome();
if (!claimRunFile(home, 'run.json')) process.exit(1);
const store = new DatabaseSync(join(home, 'store.sqlite'));
const layout = Number(store.prepare('PRAGMA user_version').get()?.['user_version']);
store.prepare('VACUUM INTO ?').run(storeCopyPath(home, layout));
store.exec(`CREATE TABLE newer_layout (id INTEGER); PRAGMA user_version = ${layout + 1};`);
setTimeout(() => writeRunFile(home, { version: 1, pid: process.pid, port: 9, token: 'slow', startedAt: new Date().toISOString() }), runFileAfterMs);
setInterval(() => {}, 60_000);
