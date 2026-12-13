/**
 * Resource accounting. Every transfer of a conserved quantity (energy, mass, ...) between named
 * accounts is recorded, so balances and flow networks are derived from real bookkeeping.
 * Accounts starting with '@' are external sources/sinks and are excluded from conservation checks.
 */
export interface LedgerData {
  totals: Record<string, number>;
  balances: Record<string, number>;
}

export class Ledger {
  /** cumulative flow per "resource|from>to" */
  totals = new Map<string, number>();
  /** balance per "resource|account" */
  balances = new Map<string, number>();

  transfer(resource: string, from: string, to: string, amount: number): void {
    if (amount === 0 || !(amount === amount)) return;
    const k = resource + '|' + from + '>' + to;
    this.totals.set(k, (this.totals.get(k) ?? 0) + amount);
    const kf = resource + '|' + from;
    const kt = resource + '|' + to;
    this.balances.set(kf, (this.balances.get(kf) ?? 0) - amount);
    this.balances.set(kt, (this.balances.get(kt) ?? 0) + amount);
  }

  balance(resource: string, account: string): number {
    return this.balances.get(resource + '|' + account) ?? 0;
  }

  /** Sum of balances over internal (non-'@') accounts. */
  internalTotal(resource: string): number {
    let s = 0;
    for (const [k, v] of this.balances) {
      const [r, acc] = k.split('|');
      if (r === resource && !acc.startsWith('@')) s += v;
    }
    return s;
  }

  flows(resource: string): { from: string; to: string; total: number }[] {
    const out: { from: string; to: string; total: number }[] = [];
    for (const [k, v] of this.totals) {
      const [r, ft] = k.split('|');
      if (r !== resource) continue;
      const [from, to] = ft.split('>');
      out.push({ from, to, total: v });
    }
    return out;
  }

  resources(): string[] {
    const s = new Set<string>();
    for (const k of this.totals.keys()) s.add(k.split('|')[0]);
    return [...s];
  }

  save(): LedgerData {
    return { totals: Object.fromEntries(this.totals), balances: Object.fromEntries(this.balances) };
  }
  load(d: LedgerData): void {
    this.totals = new Map(Object.entries(d.totals));
    this.balances = new Map(Object.entries(d.balances));
  }
}
