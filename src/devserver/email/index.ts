/**
 * The dev / self-host email service — the full edge pipeline in Node, reusable
 * by the future self-host runtime (this folder has NO Vite/devserver coupling).
 *
 * Split for the sync-wasm constraint: `prepare()` is SYNCHRONOUS (parse +
 * validate + dedup + budget + per-recipient cap) and returns the terminal status
 * to hand the guest now; `deliver()` is ASYNC (the actual provider send). A
 * synchronous host (the dev server) fires `deliver()` and returns `Sent`
 * optimistically; an async-capable host (a future self-host) can `await deliver()`
 * for the true status.
 */
import { loadEnvFiles } from '../config/dotenv.js';
import { EmailCaps } from './caps.js';
import { type ResolvedEmailConfig, resolveEmailConfig } from './config.js';
import { type OutboundMessage, sendVia } from './providers.js';
import { EmailStatus } from './status.js';
import { validRecipient } from './validate.js';
import { type ParsedEmail, parseEmailBlob } from './wire.js';

import type { EmailBackendConfig } from 'toiljs/shared';

export { EmailStatus } from './status.js';
export type { ResolvedEmailConfig } from './config.js';

export interface PrepareResult {
    /** The status to return to the guest now. `Sent` means proceed to `deliver`. */
    readonly status: EmailStatus;
    /** The parsed message, present iff `status === Sent` (caller should deliver). */
    readonly parsed: ParsedEmail | null;
}

export class NodeEmailService {
    private readonly caps = new EmailCaps();
    constructor(private readonly config: ResolvedEmailConfig) {}

    /** The configured provider id (for the startup banner / logs). */
    get providerLabel(): string {
        return `${this.config.provider} (${this.config.from})`;
    }

    /**
     * Synchronous pre-send: parse the wire blob, validate the recipient, then
     * dedup + per-minute/day budget + per-recipient cap (all committing). Returns
     * a terminal status (`BadRecipient` / `Deduped` / `Budget` / `RecipientCapped`),
     * or `{ status: Sent, parsed }` meaning the caller should `deliver(parsed)`.
     */
    prepare(blob: Buffer, now: number = Date.now()): PrepareResult {
        const parsed = parseEmailBlob(blob);
        if (parsed === null || !validRecipient(parsed.to)) {
            return { status: EmailStatus.BadRecipient, parsed: null };
        }
        if (this.caps.isDuplicate(parsed.to, parsed.purpose, now)) {
            return { status: EmailStatus.Deduped, parsed: null };
        }
        if (!this.caps.budgetOk(this.config.maxPerMin, this.config.maxPerDay, now)) {
            return { status: EmailStatus.Budget, parsed: null };
        }
        if (!this.caps.recipientOk(parsed.to, this.config.maxPerRecipientPerHour, now)) {
            return { status: EmailStatus.RecipientCapped, parsed: null };
        }
        return { status: EmailStatus.Sent, parsed };
    }

    /** Actually send via the configured provider; resolves to the real status. */
    deliver(parsed: ParsedEmail): Promise<EmailStatus> {
        const msg: OutboundMessage = {
            from: this.config.from,
            to: parsed.to,
            subject: parsed.subject,
            body: parsed.body,
            html: parsed.html,
        };
        return sendVia(this.config, msg);
    }
}

// --- What the host shows of an outgoing message -------------------------------

/**
 * Who may see message content besides its recipient. A message can carry a sign-in
 * code or a password-reset link, so a production host shows none of it.
 */
export const EmailVisibility = {
    /** Kept in memory for a test that hosts the module itself. The default. */
    Capture: 'capture',
    /** `toiljs dev`: also drawn in the terminal, so confirm/reset/2FA work without an inbox. */
    Console: 'console',
    /** `toiljs start`: neither kept nor drawn; the log names the purpose and a masked recipient. */
    Private: 'private',
} as const;

export type EmailVisibility = (typeof EmailVisibility)[keyof typeof EmailVisibility];

let visibility: EmailVisibility = EmailVisibility.Capture;

/** Set by the server entry points, once at startup. */
export function setEmailVisibility(value: EmailVisibility): void {
    visibility = value;
}

export function emailVisibility(): EmailVisibility {
    return visibility;
}

/** `jane@example.com` -> `j***@example.com`; nothing recognizable for a malformed address. */
export function maskRecipient(to: string): string {
    const at = to.lastIndexOf('@');
    return at < 1 ? '***' : `${to.charAt(0)}***${to.slice(at)}`;
}

// --- Test-only capture seam ---------------------------------------------------

/**
 * A message the dev email pipeline decided to send (a real provider send, or the
 * unconfigured stub), captured for TESTS ONLY. The built-in auth controller
 * delivers its one-time confirm/reset tokens via email, so an e2e test reads the
 * token straight out of the emitted link here. This is NOT a production path —
 * the edge never imports this module, and real sends are unchanged.
 */
export interface SentEmail {
    readonly to: string;
    readonly subject: string;
    /** Plain-text body (the confirm/reset link appears here and in `html`). */
    readonly text: string;
    readonly html: string;
    /** Short non-PII tag the guest passed (e.g. `verify`, `reset`). */
    readonly purpose: string;
}

/** Bounded ring of the most-recent dev sends (test seam). */
export const __sentEmails: SentEmail[] = [];
const SENT_EMAILS_MAX = 256;

/**
 * Record one dev send into {@link __sentEmails}. Called at the exact point the
 * dev pipeline decides to send/stub, so it captures precisely the messages the
 * guest emitted (and nothing it dropped/deduped).
 */
export function recordSentEmail(msg: ParsedEmail): void {
    if (visibility === EmailVisibility.Private) return;
    __sentEmails.push({
        to: msg.to,
        subject: msg.subject,
        text: msg.body,
        html: msg.html,
        purpose: msg.purpose,
    });
    while (__sentEmails.length > SENT_EMAILS_MAX) __sentEmails.shift();
}

/** Clear the captured dev-send ring (tests call this between cases). */
export function __clearSentEmails(): void {
    __sentEmails.length = 0;
}

// --- Process-level singleton (one project per dev/self-host process) ----------

let service: NodeEmailService | null = null;

export interface EmailInitResult {
    /** The service, or `null` when email is unconfigured / invalid. */
    readonly service: NodeEmailService | null;
    /** A note for the startup banner: the provider label, or a config warning. */
    readonly note: string | null;
}

/**
 * Build the email service from the `toil.config.ts` `email` section + the
 * project's `.env.secrets` (`TOIL_EMAIL_*`, holding the API key) and install it
 * as the process singleton. Call once at startup. Returns a startup note.
 */
export function initEmailService(
    root: string,
    cfgEmail: EmailBackendConfig | null | undefined,
): EmailInitResult {
    const reserved = loadEnvFiles(root).reserved;
    const { config, warning } = resolveEmailConfig(cfgEmail, reserved);
    service = config === null ? null : new NodeEmailService(config);
    return { service, note: service === null ? warning : service.providerLabel };
}

/** The installed email service, or `null` when email is not configured. */
export function getEmailService(): NodeEmailService | null {
    return service;
}

/** Reset the singleton (tests). */
export function resetEmailService(): void {
    service = null;
}
