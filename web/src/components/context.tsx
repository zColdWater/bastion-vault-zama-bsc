import { createContext, useContext } from 'react';
import type { Address } from 'viem';

import type { Backend, TxView } from '../lib/backend';
import type { HandleSource } from './ui';

export interface DecryptEntry {
  value?: bigint;
  error?: string;
  denied?: boolean;
}

export interface ConsoleState {
  backend: Backend;
  /** Handle provenance shown on every chip. */
  source: HandleSource;
  /** Live: the connected account (the only possible sender). Sandbox: undefined (personas are picked per view). */
  liveAccount?: Address;
  liveReady: boolean;
  liveBlocker?: string;
  /** Decryption results, keyed by `${actor}:${handle}` — a value one principal decrypted never leaks to another. */
  decrypted: ReadonlyMap<string, DecryptEntry>;
  setDecrypted: (actor: Address, handle: string, entry: DecryptEntry) => void;
  lastPay?: TxView;
  setLastPay: (tx: TxView) => void;
  activity: TxView[];
  inspect: (handle: string) => void;
}

export const ConsoleContext = createContext<ConsoleState | null>(null);

export function useConsole(): ConsoleState {
  const c = useContext(ConsoleContext);
  if (!c) throw new Error('ConsoleContext missing');
  return c;
}

export const decryptKey = (actor: string, handle: string) => `${actor.toLowerCase()}:${handle}`;
