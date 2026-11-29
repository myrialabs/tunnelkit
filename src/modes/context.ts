/**
 * Shared plumbing for the per-mode controllers.
 *
 * Each mode ({@link QuickMode}, {@link RemoteMode}, {@link LocalMode})
 * is a thin facade that owns its own registry but leans on a common
 * {@link ManagerContext} for everything cross-cutting: binary resolution,
 * persistence, event emission, and the data directory. `TunnelKit` builds the
 * context and wires the three facades together — see `tunnelkit.ts`.
 */

import { rmSync } from 'fs';
import { createServer } from 'net';
import type { CloudflaredRunOptions, CloudflaredTunnel, ConnectionInfo } from '../cloudflared-tunnel.js';
import { HealthMonitor, type ResolvedHealthOptions, type TunnelHealth } from '../health.js';
import type { Logger } from '../logger.js';
import type { RunState } from '../run-state.js';
import type { TunnelStore } from '../store.js';
import type { IngressInfo, ProgressCallback } from '../types.js';

/** State and helpers the per-mode controllers need from the owning manager. */
export interface ManagerContext {
	/** Directory for cert.pem, tunnel credentials, and generated configs. */
	readonly dataDir: string;
	/** Directory holding the managed cloudflared binary. */
	readonly installDir: string;
	/** Resolved (never-undefined) logger. */
	readonly log: Required<Logger>;
	/** Quick-tunnel URL timeout in ms. */
	readonly quickTimeoutMs: number;
	/** Remote/local connection timeout in ms. */
	readonly connectTimeoutMs: number;
	/** Predicate used during name-conflict recovery (see TunnelKitOptions). */
	readonly isTunnelKnown: (tunnelId: string) => boolean;
	/** The persistence store backing auto-save. */
	readonly store: TunnelStore;
	/** Path to the origin certificate this manager uses. */
	readonly certPath: string;
	/** cloudflared's default cert location, migrated into `dataDir` on first use. */
	readonly defaultCloudflaredCert: string;
	/** Resolve a usable binary path or throw {@link CloudflaredMissingError}. */
	requireBinary(onProgress?: ProgressCallback): string;
	/** Re-emit the aggregate `status-changed` event for the whole manager. */
	emitStatus(): void;
	/** Emit a remote `ingress-update` event. */
	emitIngress(id: string, ingress: IngressInfo[]): void;
	/** Emit a `connection` up/down event as edge connections come and go. */
	emitConnection(id: string, info: ConnectionInfo, status: 'up' | 'down'): void;
	/** Create `dataDir` if it does not yet exist. */
	ensureDataDir(): void;
	/** Whether tunnels run detached and are recorded for `adoptAll()`. */
	readonly persistent: boolean;
	/** Health check settings, or `null` when health checks are off. */
	readonly health: ResolvedHealthOptions | null;
	/** Records of running tunnels, for adoption by a later process. */
	readonly runState: RunState;
	/** Emit a `health` event (and `status-changed` when the state changed). */
	emitHealth(id: string, health: TunnelHealth, previous: TunnelHealth): void;
	/** Emit a `recovered` event for a quick tunnel replaced with a new URL. */
	emitRecovered(id: string, previousUrl: string, publicUrl: string): void;
}

/** A free TCP port on 127.0.0.1, for cloudflared's metrics server. */
export function freeLocalPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.unref();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			server.close(() => (port ? resolve(port) : reject(new Error('No free port for cloudflared metrics'))));
		});
	});
}

/** How a new tunnel process is run: a log file and a metrics server always, detached when persistent. */
export async function runOptionsFor(ctx: ManagerContext, id: string): Promise<Required<CloudflaredRunOptions>> {
	return {
		// One file per process: a replacement for the same id must not truncate
		// the log its predecessor is still writing.
		logFile: ctx.runState.logFileFor(`${id}-${Date.now().toString(36)}`),
		metricsAddress: `127.0.0.1:${await freeLocalPort()}`,
		detached: ctx.persistent
	};
}

export interface TunnelWiring {
	connections: ConnectionTracker;
	/** Health checks, or `null` when they are off. Started by `startHealth()`. */
	monitor: HealthMonitor | null;
	/** Begin health checks — call once the tunnel is up. */
	startHealth(): void;
}

export interface WireOptions {
	id: string;
	/** Prefix for log lines, e.g. `quick:http://localhost:3000`. */
	label: string;
	tunnel: CloudflaredTunnel;
	/** The tunnel's public URL right now ('' while unknown). */
	publicUrl: () => string;
	/** Whether this process is still the one registered under `id` (it may have been replaced). */
	isCurrent: () => boolean;
	/** Remove it from the owning mode's registry. */
	onExit: () => void;
	/** Extra reaction to every health reading (quick recovery). */
	onHealth?: (health: TunnelHealth, previous: TunnelHealth) => void;
}

/**
 * The wiring every mode gives a tunnel process: connections into a tracker
 * and the manager's events, health checks, and cleanup when it exits.
 */
export function wireTunnel(ctx: ManagerContext, opts: WireOptions): TunnelWiring {
	const { id, label, tunnel } = opts;
	const connections = new ConnectionTracker();
	tunnel.on('connected', (info) => {
		connections.apply(info, 'up');
		if (opts.isCurrent()) ctx.emitConnection(id, info, 'up');
	});
	tunnel.on('disconnected', (info) => {
		connections.apply(info, 'down');
		if (opts.isCurrent()) ctx.emitConnection(id, info, 'down');
	});
	tunnel.on('error', (error) => ctx.log.error(`[${label}] error:`, error));

	const monitor = ctx.health && tunnel.metricsAddress
		? new HealthMonitor({
			id,
			options: ctx.health,
			metricsAddress: tunnel.metricsAddress,
			publicUrl: opts.publicUrl,
			loggedConnections: () => connections.list().length,
			onHealth: (health, previous) => {
				if (!opts.isCurrent()) return;
				ctx.emitHealth(id, health, previous);
				opts.onHealth?.(health, previous);
			}
		})
		: null;

	tunnel.on('exit', (code) => {
		monitor?.stop();
		ctx.log.log(`[${label}] exit code ${code}`);
		const record = ctx.runState.list().find((r) => r.id === id);
		if (record && record.pid === tunnel.pid) ctx.runState.remove(id);
		if (tunnel.logFile) rmSync(tunnel.logFile, { force: true });
		if (!opts.isCurrent()) return;
		opts.onExit();
		ctx.emitStatus();
	});

	return { connections, monitor, startHealth: () => monitor?.start() };
}

/**
 * Tracks the live edge connections for a single tunnel, keyed by connection id.
 * cloudflared opens several HA connections once a tunnel goes live, so a
 * non-empty tracker means the tunnel is actually reachable over the edge. Each
 * mode keeps one per running tunnel and surfaces it in its `snapshot()`.
 */
export class ConnectionTracker {
	private readonly live = new Map<string, ConnectionInfo>();

	/** Record a connection coming up (`'up'`) or going down (`'down'`). */
	apply(info: ConnectionInfo, status: 'up' | 'down'): void {
		if (status === 'up') this.live.set(info.id, info);
		else this.live.delete(info.id);
	}

	/** The connections currently live, in insertion order. */
	list(): ConnectionInfo[] {
		return [...this.live.values()];
	}
}

export interface WaitForStartOptions<T> {
	timeoutMs: number;
	timeoutMessage: string;
	failMessage: string;
	attach: (succeed: (value: T) => void) => void;
	/** Abort the start early (stops the process and rejects with an `AbortError`). */
	signal?: AbortSignal;
}

/** Rejection reason when a start is aborted via its `AbortSignal`. */
export class AbortError extends Error {
	constructor() {
		super('Aborted');
		this.name = 'AbortError';
	}
}

/**
 * Await a tunnel reaching its "started" state. Resolves with the value passed
 * to `succeed` (e.g. the public URL), or rejects on timeout, process error, a
 * non-zero early exit, or an abort signal — stopping the process in every
 * failure path.
 */
export function waitForStart<T>(tunnel: CloudflaredTunnel, opts: WaitForStartOptions<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;

		const onAbort = (): void => finish(() => {
			tunnel.stop();
			reject(new AbortError());
		});

		const finish = (action: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
			action();
		};

		if (opts.signal?.aborted) {
			onAbort();
			return;
		}
		opts.signal?.addEventListener('abort', onAbort, { once: true });

		const timer = setTimeout(() => finish(() => {
			tunnel.stop();
			reject(new Error(opts.timeoutMessage));
		}), opts.timeoutMs);

		opts.attach((value) => finish(() => resolve(value)));
		tunnel.once('error', (error) => finish(() => {
			tunnel.stop();
			reject(error);
		}));
		tunnel.once('exit', (code) => {
			if (code !== 0 && code !== null) finish(() => reject(new Error(opts.failMessage)));
		});
	});
}
