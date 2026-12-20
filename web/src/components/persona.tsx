import { useState } from 'react';
import type { Address } from 'viem';

import { shortAddr } from '../lib/format';
import { useConsole } from './context';
import { Addr, Badge } from './ui';

export interface PersonaOption {
  key: string;
  label: string;
  address: Address;
  hint?: string;
}

/**
 * Sandbox: pick which principal sends the next call (to show both the happy path and the reverts).
 * Live: the sender is always the connected wallet — shown read-only.
 */
export function usePersona(options: PersonaOption[]) {
  const { backend, liveAccount } = useConsole();
  const [key, setKey] = useState(options[0]?.key ?? '');
  const selected = options.find((o) => o.key === key) ?? options[0];
  const actor: Address | undefined = backend.mode === 'live' ? liveAccount : selected?.address;
  const picker =
    backend.mode === 'live' ? (
      <div className="small">
        Sending as{' '}
        {liveAccount ? (
          <>
            <Addr address={liveAccount} link /> <Badge tone="live">your wallet</Badge>
          </>
        ) : (
          <Badge tone="warn">no wallet connected</Badge>
        )}
      </div>
    ) : (
      <div className="persona" role="group" aria-label="Acting principal">
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            aria-pressed={o.key === selected?.key}
            onClick={() => setKey(o.key)}
            title={o.hint}
          >
            <span className="p-name">{o.label}</span>
            <span className="p-addr">{shortAddr(o.address)}</span>
          </button>
        ))}
      </div>
    );
  return { actor, picker, personaKey: selected?.key };
}
