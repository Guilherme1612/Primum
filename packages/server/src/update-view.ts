// A newer Primum release, as the update card shows it. `stopsAgents`: the release has
// another terminal host protocol than the running terminal host, so the install stops every
// Agent. `step`: `held` waits until no Agent is working; `installing` ends this server.
// `problem`: why the last install did not go on, in plain words.
export type UpdateOffer = {
  version: string;
  stopsAgents: boolean;
  step: 'ready' | 'downloading' | 'held' | 'installing';
  problem: string | null;
};
