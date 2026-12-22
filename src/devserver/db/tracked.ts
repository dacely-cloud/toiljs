/** Counts changes to the persisted maps, so a dispatch that changed nothing costs no disk write. */
export class ChangeCounter {
    private count = 0;

    /** Grows with every change; equal values mean nothing changed in between. */
    public get value(): number {
        return this.count;
    }

    public bump(): void {
        this.count++;
    }
}

/**
 * A `Map` that reports each change to its counter. A caller that mutates a nested
 * value in place must `set` the owning entry again afterwards.
 */
export class TrackedMap<K, V> extends Map<K, V> {
    public constructor(private readonly changes: ChangeCounter) {
        super();
    }

    public override set(key: K, value: V): this {
        this.changes.bump();
        return super.set(key, value);
    }

    public override delete(key: K): boolean {
        const deleted = super.delete(key);
        if (deleted) this.changes.bump();
        return deleted;
    }

    public override clear(): void {
        if (this.size > 0) this.changes.bump();
        super.clear();
    }
}
