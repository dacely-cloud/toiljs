/**
 * In-process send caps for the dev / self-host mailer, mirroring the edge's
 * `mailer.rs::Caps` (dedup + per-recipient hourly) and `host/email_budget.rs`
 * (per-minute + per-day sliding-window budget). Single Node process, so plain
 * counters — no atomics. The clock is passed in (`Date.now()` in prod, a fake in
 * tests).
 */
import { ExpiringMap } from '../config/expiring-map.js';

const DEDUP_WINDOW_MS = 30_000; // identical (recipient, purpose) within 30s is collapsed
const RECIPIENT_WINDOW_MS = 60 * 60 * 1000; // per-recipient hourly cap
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Bucket {
    start: number;
    count: number;
}

/** Per-key fixed window: admits up to `limit` events per `windowMs`. */
class FixedWindow {
    private readonly buckets: ExpiringMap<Bucket>;

    constructor(private readonly windowMs: number) {
        this.buckets = new ExpiringMap((b, now) => now - b.start >= windowMs);
    }

    /** `true` if this event is admitted (and counted); `false` if over the limit. */
    check(key: string, limit: number, now: number): boolean {
        const b = this.buckets.resolve(key, now, () => ({ start: now, count: 0 }));
        if (now - b.start >= this.windowMs) {
            b.start = now;
            b.count = 0;
        }
        if (b.count < limit) {
            b.count++;
            return true;
        }
        return false;
    }
}

/**
 * One sliding-window counter (current + previous bucket, the previous weighted
 * by how much of it is still inside the trailing window), mirroring the edge's
 * `email_budget.rs::Window`, so a tenant cannot send a full window's quota at the
 * boundary and another right after.
 */
class SlidingWindow {
    private startMs = 0;
    private cur = 0;
    private prev = 0;
    constructor(private readonly windowMs: number) {}

    /** Whether one more event fits under `cap` (`0` = unlimited). Rolls as a side effect. */
    underCap(cap: number, now: number): boolean {
        this.roll(now);
        return cap === 0 || this.estimate(now) < cap;
    }

    commit(): void {
        this.cur++;
    }

    private roll(now: number): void {
        if (this.startMs === 0) {
            this.startMs = now;
            return;
        }
        const delta = now - this.startMs;
        if (delta >= 2 * this.windowMs) {
            this.prev = 0;
            this.cur = 0;
            this.startMs = now;
        } else if (delta >= this.windowMs) {
            this.prev = this.cur;
            this.cur = 0;
            this.startMs += this.windowMs;
        }
    }

    private estimate(now: number): number {
        const into = Math.min(now - this.startMs, this.windowMs);
        const remain = this.windowMs - into;
        return this.cur + Math.floor((this.prev * remain) / this.windowMs);
    }
}

export class EmailCaps {
    private readonly dedup = new FixedWindow(DEDUP_WINDOW_MS);
    private readonly recipient = new FixedWindow(RECIPIENT_WINDOW_MS);
    private readonly minute = new SlidingWindow(MINUTE_MS);
    private readonly day = new SlidingWindow(DAY_MS);

    /** A repeat (recipient, purpose) inside the dedup window → collapse to the first. */
    isDuplicate(to: string, purpose: string, now: number): boolean {
        return !this.dedup.check(`${to}\0${purpose}`, 1, now);
    }

    /**
     * Whether the per-process minute AND day budgets both admit one more send;
     * commits to BOTH on success (checks both before committing either, so a
     * day-cap rejection doesn't consume a minute slot). `0` = that window unlimited.
     */
    budgetOk(maxPerMin: number, maxPerDay: number, now: number): boolean {
        const minuteOk = this.minute.underCap(maxPerMin, now);
        const dayOk = this.day.underCap(maxPerDay, now);
        if (!minuteOk || !dayOk) return false;
        this.minute.commit();
        this.day.commit();
        return true;
    }

    /** Whether this recipient is under its hourly cap (counts the send on success). */
    recipientOk(to: string, capPerHour: number, now: number): boolean {
        return this.recipient.check(to, Math.max(1, capPerHour), now);
    }
}
