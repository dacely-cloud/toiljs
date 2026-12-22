/**
 * Keyed counters that forget keys which no longer influence a decision.
 *
 * Every lookup examines the two oldest entries and drops them once spent, so a flood of
 * distinct keys (one per address) is released as traffic continues, without a timer and
 * without a pause to sweep the whole table.
 */
export class ExpiringMap<V> {
    readonly #entries = new Map<string, V>();
    readonly #spent: (value: V, now: number) => boolean;

    /** `spent` says whether forgetting `value` at `now` cannot change a later decision. */
    public constructor(spent: (value: V, now: number) => boolean) {
        this.#spent = spent;
    }

    public get size(): number {
        return this.#entries.size;
    }

    /** The value of `key`, created when absent. */
    public resolve(key: string, now: number, create: () => V): V {
        this.#expire(now);
        let value = this.#entries.get(key);
        if (value === undefined) {
            value = create();
            this.#entries.set(key, value);
        }
        return value;
    }

    #expire(now: number): void {
        let remaining = 2;
        for (const [key, value] of this.#entries) {
            this.#entries.delete(key);
            // Still counting: to the back of the queue, so the next lookups examine others.
            if (!this.#spent(value, now)) this.#entries.set(key, value);
            if (--remaining === 0) return;
        }
    }
}
