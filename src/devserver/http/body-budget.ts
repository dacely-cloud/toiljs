import type { Request, Response } from '@dacely/hyper-express';

/** Bodies up to this size are always taken, so large uploads cannot starve ordinary requests. */
const SMALL_BODY = 64 * 1024;

/** Request-body bytes all HTTP processes of one server may hold together. */
const TOTAL_BYTES = 256 * 1024 * 1024;

/** Uploads of the largest size each process always has room for. */
const MIN_FULL_BODIES = 4;

/** The share of one HTTP process: an equal part of the total, with room for a few full-size bodies. */
export function bodyBudgetPerProcess(maxBodyLength: number, processes: number): number {
    return Math.max(Math.floor(TOTAL_BYTES / processes), maxBodyLength * MIN_FULL_BODIES);
}

/**
 * Bounds the request bodies one process buffers at the same time. Space is reserved from the
 * declared length before anything is read; a chunked body declares none and reserves the limit.
 */
export class BodyBudget {
    readonly #maxBodyLength: number;
    readonly #capacity: number;
    #held = 0;

    public constructor(maxBodyLength: number, capacity: number) {
        this.#maxBodyLength = maxBodyLength;
        this.#capacity = capacity;
    }

    /** Reserve room for `request`'s body. Returns its release function, or `null` when full. */
    public reserve(request: Request, response: Response): (() => void) | null {
        const declared = Number(request.headers['content-length'] ?? 0);
        const size =
            request.headers['transfer-encoding'] === undefined ? declared : this.#maxBodyLength;
        if (!(size > SMALL_BODY)) return () => undefined;
        if (this.#held + size > this.#capacity) return null;
        this.#held += size;
        let released = false;
        const release = (): void => {
            if (released) return;
            released = true;
            this.#held -= size;
        };
        // A client that leaves before its body is complete never lets the handler finish.
        response.once('abort', () => {
            if (!request.received) release();
        });
        return release;
    }
}
