import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { addressUrl } from '../lib/chain';
import { errorMessage, shortAddr, shortHex } from '../lib/format';
import { decodeHandle, isZeroHandle } from '../lib/handles';

export type Tone = 'sim' | 'local' | 'live' | 'ok' | 'bad' | 'warn' | 'enc' | 'gold' | 'muted';

export function Badge({ tone = 'muted', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`badge ${tone}`} title={title}>
      {children}
    </span>
  );
}

export function Card(props: {
  title: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  id?: string;
  testId?: string;
}) {
  return (
    <section className="card" id={props.id} data-testid={props.testId}>
      <header className="card-head">
        <div style={{ minWidth: 0 }}>
          <h3 className="card-title">{props.title}</h3>
          {props.subtitle ? <p className="card-sub">{props.subtitle}</p> : null}
        </div>
        {props.right ? <div className="card-right">{props.right}</div> : null}
      </header>
      <div className="card-body">{props.children}</div>
    </section>
  );
}

export function Button(
  props: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: 'primary' | 'ghost' | 'danger' | 'default';
    size?: 'sm' | 'md';
    busy?: boolean;
  },
) {
  const { variant = 'default', size = 'md', busy, children, className, disabled, ...rest } = props;
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      className={`btn ${variant === 'default' ? '' : variant} ${size === 'sm' ? 'sm' : ''} ${className ?? ''}`}
    >
      {busy ? <span className="spinner" aria-hidden /> : null}
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function Notice({
  tone,
  children,
  testId,
}: {
  tone?: 'ok' | 'bad' | 'warn' | 'enc';
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div className={`notice ${tone ?? ''}`} data-testid={testId}>
      {children}
    </div>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint ? <div className="stat-hint">{hint}</div> : null}
    </div>
  );
}

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="copy"
      title="Copy"
      aria-label="Copy to clipboard"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            window.setTimeout(() => setDone(false), 1200);
          },
          () => undefined,
        );
      }}
    >
      {done ? '✓' : '⧉'}
    </button>
  );
}

export function Addr({ address, label, link }: { address: string; label?: string; link?: boolean }) {
  return (
    <span className="nowrap">
      {link ? (
        <a className="addr" href={addressUrl(address)} target="_blank" rel="noreferrer" title={address}>
          {shortAddr(address)}
        </a>
      ) : (
        <span className="addr" title={address}>
          {shortAddr(address)}
        </span>
      )}
      <CopyButton text={address} />
      {label ? <span className="addr-label">{label}</span> : null}
    </span>
  );
}

export type HandleSource = 'SIM' | 'LIVE' | 'LOCAL';

/** A ciphertext handle chip: shows where it came from and opens the decoder on click. */
export function HandleChip({
  handle,
  source,
  onInspect,
}: {
  handle: string;
  source: HandleSource;
  onInspect?: (h: string) => void;
}) {
  if (isZeroHandle(handle)) {
    return (
      <span className="handle zero" title="Uninitialised handle (bytes32(0))">
        0x0…0 <span className="src">UNSET</span>
      </span>
    );
  }
  const d = decodeHandle(handle);
  const title = `${handle}\n${d ? `${d.typeName} · chainId ${d.chainId.toString()} · ${d.computed ? 'computed' : `input #${d.index}`}` : ''}${
    source === 'SIM' ? '\nSandbox handle: handle-shaped id, not a ciphertext' : ''
  }`;
  return (
    <span
      className="handle"
      title={title}
      role="button"
      tabIndex={0}
      onClick={() => onInspect?.(handle)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onInspect?.(handle);
      }}
    >
      {shortHex(handle, 6, 6)}
      <span className="src">{source}</span>
      <CopyButton text={handle} />
    </span>
  );
}

export function Spinner() {
  return <span className="spinner" aria-hidden />;
}

/** Async data with stale-while-revalidate semantics (keeps the last value while reloading). */
export function useAsync<T>(fn: () => Promise<T>, deps: readonly unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    fnRef.current().then(
      (data) => alive && setState({ data, loading: false }),
      (e: unknown) => alive && setState((s) => ({ data: s.data, error: errorMessage(e), loading: false })),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

/** Runs a user action with a busy flag and streamed progress text. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const run = useCallback(async (fn: (progress: (m: string) => void) => Promise<void>) => {
    setBusy(true);
    setStatus(undefined);
    try {
      await fn((m) => setStatus(m));
      setStatus(undefined);
    } catch (e) {
      setStatus(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, status, setStatus, run };
}
