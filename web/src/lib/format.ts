/** cUSDm / cUSDT-style confidential stablecoins use 6 decimals. */
export const DECIMALS = 6;
const UNIT = 10n ** BigInt(DECIMALS);
export const UINT64_MAX = (1n << 64n) - 1n;

/** Parses a user-entered USD amount ("1.25", "1,000") into token base units. Throws on bad input. */
export function parseUsd(input: string): bigint {
  const s = input.replace(/[,_\s]/g, '');
  if (!/^\d+(\.\d{0,6})?$/.test(s)) throw new Error('Enter an amount like 1.25 (max 6 decimals)');
  const [whole = '0', frac = ''] = s.split('.');
  const value = BigInt(whole) * UNIT + BigInt((frac + '000000').slice(0, DECIMALS));
  if (value > UINT64_MAX) throw new Error('Amount exceeds the euint64 range');
  return value;
}

/** Formats base units as a fixed 2-decimal USD string (more decimals only when needed). */
export function fmtUsd(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / UNIT;
  const frac = (abs % UNIT).toString().padStart(DECIMALS, '0');
  const trimmed = frac.replace(/0+$/, '');
  const shown = trimmed.length <= 2 ? frac.slice(0, 2) : trimmed;
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}.${shown}`;
}

export const shortHex = (hex: string, head = 6, tail = 4) =>
  hex.length <= head + tail + 2 ? hex : `${hex.slice(0, head + 2)}…${hex.slice(-tail)}`;

export const shortAddr = (address: string) => shortHex(address, 4, 4);

export function fmtTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC');
}

export const fmtInt = (n: number | bigint | string) => BigInt(n).toLocaleString('en-US');

export function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const short = (e as { shortMessage?: unknown }).shortMessage;
    return typeof short === 'string' && short.length > 0 ? short : e.message;
  }
  return String(e);
}
