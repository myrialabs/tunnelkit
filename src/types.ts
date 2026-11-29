import type { ConnectionInfo } from './cloudflared-tunnel.js';
import type { TunnelHealth } from './health.js';

/** The three kinds of Cloudflare Tunnel tunnelkit can run. */
export type TunnelType = 'quick' | 'remote' | 'local';

/** A single ingress mapping (public hostname → local service). */
export interface IngressInfo {
	hostname?: string;
	service: string;
}

/** A persisted remote (token-based) tunnel configuration. */
export interface RemoteTunnelConfig {
	id: string;
	name: string;
	token: string;
}

/** A persisted local (named) tunnel configuration. */
export interface LocalTunnelConfig {
	id: string;
	name: string;
	tunnelId: string;
	credentialsFile: string;
	ingress: IngressInfo[];
}

/** A tunnel currently being managed by a {@link TunnelKit}. */
export interface ActiveTunnel {
	/** Stable identifier: `quick:<service>` for quick tunnels, or the caller-supplied id. */
	id: string;
	type: TunnelType;
	/** Resolved local service for quick tunnels (e.g. `http://localhost:3000`); absent for remote/local (ingress-driven). */
	service?: string;
	/** Best-effort public URL (TryCloudflare URL, or `https://<first-hostname>`). */
	publicUrl: string;
	/** ISO timestamp of when the tunnel started. */
	startedAt: string;
	/** Minutes until auto-stop (quick tunnels only); absent or `0` means no auto-stop. */
	autoStopMinutes?: number;
	/** Name for remote/local tunnels. */
	name?: string;
	/** Ingress rules for remote/local tunnels. */
	ingress?: IngressInfo[];
	/**
	 * Live edge connections cloudflared currently holds to Cloudflare. Empty until
	 * the tunnel is publicly reachable; a non-empty list means it is actually
	 * serving traffic. Use `.length` for a quick "is it up / how healthy" check.
	 */
	connections: ConnectionInfo[];
	/**
	 * Whether the tunnel is actually reachable — see `TunnelHealth`. Prefer this
	 * over `connections` to decide what to show: a tunnel can hold connections
	 * while its public URL does not reach it. Absent when health checks are off.
	 */
	health?: TunnelHealth;
}

/** Progress stages emitted during a tunnel start, for UI feedback. */
export type ProgressStage =
	| 'checking-binary'
	| 'binary-ready'
	| 'starting-tunnel'
	| 'generating-url'
	| 'connected';

/** Progress callback passed to start methods. */
export type ProgressCallback = (stage: ProgressStage, data?: Record<string, unknown>) => void;
