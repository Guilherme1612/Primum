import { useState } from 'react';
import type { Snapshot } from '@primum/server/snapshot';
import { Icon } from './icons.tsx';

type UpdateOffer = NonNullable<Snapshot['update']>;

// The update card: a newer Primum release, and the buttons that install it. Later hides it
// until the next release.
export function UpdateCard(props: { offer: UpdateOffer | null }) {
  const [later, setLater] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ version: string; text: string } | null>(null);
  const { offer } = props;
  if (offer === null || offer.version === later) return null;
  const { version, stopsAgents, step } = offer;

  async function install(flag: string[]) {
    setRefusal(null);
    const reply = await window.primum.run(['update', 'install', ...flag]);
    if (reply.exitCode !== 0) setRefusal({ version, text: reply.stderr.trim() });
  }

  const problem = offer.problem ?? (refusal?.version === version ? refusal.text : null);
  return (
    <section className="update-card" role="region" aria-label="Update">
      <strong>Primum {version} is ready</strong>
      {stopsAgents && (
        <div className="caution" role="note">
          <Icon name="warn" size={15} />
          <span>This update stops all agents.</span>
        </div>
      )}
      {step === 'held' && <p className="said">It waits until no Agent works, then stops them and installs.</p>}
      {step === 'downloading' && (
        <p className="said">
          <span className="spin" /> Downloading and checking the installer.
        </p>
      )}
      {step === 'installing' && <p className="said">Installing. Primum starts again when it is done.</p>}
      {problem && (
        <p className="refusal" role="alert">
          {problem}
        </p>
      )}
      {(step === 'ready' || step === 'held') && (
        <div className="update-buttons">
          {step === 'ready' && (
            <button type="button" className="btn" onClick={() => setLater(version)}>
              Later
            </button>
          )}
          {stopsAgents && step === 'ready' && (
            <button type="button" className="btn" onClick={() => install(['--when-idle'])}>
              Update when agents are idle
            </button>
          )}
          {stopsAgents ? (
            <button type="button" className="btn primary" onClick={() => install(['--stop-agents'])}>
              Stop all agents and update
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => install([])}>
              Install and restart
            </button>
          )}
        </div>
      )}
    </section>
  );
}
