/** The live-update WebSocket channel shared by both self-host servers. */
import { type Request, type Response, type Server, type Websocket } from '@dacely/hyper-express';

const WS_MAX_PAYLOAD_LENGTH = 1024 * 1024;
const WS_IDLE_TIMEOUT = 120;
const WS_MAX_BACKPRESSURE = 1024 * 1024 * 2;

/** Options for {@link installChannel}. */
export interface ChannelServerOptions {
    /** WebSocket path clients connect to. */
    readonly path: string;
    /** Origins allowed to connect in addition to the server's own. */
    readonly allowedOrigins?: readonly string[];
    /**
     * Send every message a client sends to every client of the same process, the sender
     * included. The channel has no accounts, so any visitor can then write to all others.
     */
    readonly relay?: boolean;
    readonly onClientCount?: (count: number) => void;
}

/** Server side of the installed channel. */
export interface ChannelServer {
    /** Sends a message to every connected client. */
    broadcast(message: string): void;
    clientCount(): number;
}

/**
 * Whether a WebSocket upgrade from `origin` may connect. A missing `Origin` (non-browser clients
 * like curl or server-to-server) is allowed; a browser `Origin` must match the host the server was
 * reached at (same-origin) or be in the explicit allowlist. This blocks cross-site WebSocket
 * hijacking, where a page the victim visits opens a socket to this server from their browser.
 */
export function isWsOriginAllowed(
    origin: string | undefined,
    hostHeader: string | undefined,
    allowed?: readonly string[],
): boolean {
    if (!origin) return true;
    if (allowed?.includes(origin)) return true;
    try {
        return new URL(origin).host === hostHeader;
    } catch {
        return false;
    }
}

/** Serves the channel: server broadcasts always, messages between clients only with `relay`. */
export function installChannel(app: Server, options: ChannelServerOptions): ChannelServer {
    const clients = new Set<Websocket>();
    const broadcast = (message: string): void => {
        for (const client of clients) client.send(message);
    };
    app.ws(
        options.path,
        {
            message_type: 'String',
            max_payload_length: WS_MAX_PAYLOAD_LENGTH,
            idle_timeout: WS_IDLE_TIMEOUT,
            max_backpressure: WS_MAX_BACKPRESSURE,
        },
        (ws) => {
            clients.add(ws);
            options.onClientCount?.(clients.size);
            ws.send(JSON.stringify({ type: 'connected', clients: clients.size }));
            if (options.relay === true) ws.on('message', broadcast);
            ws.on('drain', () => {});
            ws.on('close', () => {
                clients.delete(ws);
                options.onClientCount?.(clients.size);
            });
        },
    );
    // Registered AFTER `app.ws` so it overrides that route's default upgrade handler
    // (hyper-express links it to the companion ws route).
    app.upgrade(options.path, (request: Request, response: Response) => {
        if (
            !isWsOriginAllowed(request.headers.origin, request.headers.host, options.allowedOrigins)
        ) {
            response.status(403).send();
            return;
        }
        response.upgrade({});
    });
    return { broadcast, clientCount: () => clients.size };
}
