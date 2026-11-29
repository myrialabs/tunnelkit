/**
 * TunnelKit
 *
 * High-level orchestration for the three Cloudflare Tunnel modes, each exposed
 * as its own namespace so it's always clear which mode an operation belongs to:
 *
 * - **`tk.quick`**  — random `*.trycloudflare.com` URL, no account needed.
 * - **`tk.remote`** — dashboard-managed tunnel run from a token; ingress is
 *                     synced from cloudflared's config push.
 * - **`tk.local`**  — locally-managed named tunnel (login → create → route DNS →
 *                     run from a generated config file). The only mode that
 *                     touches your Cloudflare account, so `login`, `list`,
 *                     `delete`, etc. all live under `tk.local`.
 *
 * The manager owns the cross-cutting concerns: the cloudflared binary, an
 * aggregate registry/`list()` across all modes, and events. By default it also
 * **persists** the remote and local tunnels you start (to `<dataDir>/config.json`),
 * so you can restore them later through `tk.store`. Set `dataDir` to change where
 * that lives. Quick tunnels are ephemeral and never saved.
 *
 * Every tunnel is health-checked (see `health.ts`): cloudflared's metrics
 * server says whether it is connected to Cloudflare, and a request to its
 * public URL says whether that URL actually reaches it. cloudflared's log alone
 * cannot tell — it keeps "retrying" through an outage without reporting the
 * connection it lost.
 *
 * With `persistent: true`, tunnels run detached and are recorded under
 * `<dataDir>/run/`, so they survive this process: `detachAll()` lets go of them
 * on a planned restart and `adoptAll()` in the next process picks them back up,
 * URL and all. `stop()`/`stopAll()` still end them.
 *
 * Emits:
 * - 'status-changed' (tunnels: ActiveTunnel[])          when a tunnel starts/stops, its connections or its health state change
 * - 'ingress-update' ({ id, ingress })                  when a remote tunnel's ingress syncs
 * - 'connection'     ({ id, info, status })             as edge connections come up / go down
 * - 'health'         ({ id, health, previous })         after every health check
 * - 'recovered'      ({ id, previousUrl, publicUrl })   when an unreachable quick tunnel was replaced (new URL)
 *
 * Each `ActiveTunnel` from `list()` carries its `health` and live
 * `connections`, so listening to `status-changed` alone is enough to keep a
 * "is it public / is it reachable" view up to date.
 */

import { EventEmitter } from 'events';
import { existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { CloudflaredMissingError, type ConnectionInfo } from './cloudflared-tunnel.js';
import { resolveCloudflaredBinary, defaultInstallDir } from './binary.js';
import { resolveLogger, type Logger } from './logger.js';
import { BinaryManager } from './binary-manager.js';
import { isPidAlive } from './cloudflared-tunnel.js';
import { readEdgeConnections, resolveHealthOptions, type HealthOptions, type TunnelHealth } from './health.js';
import { RunState } from './run-state.js';
import { TunnelStore } from './store.js';
import type { ActiveTunnel, IngressInfo, ProgressCallback } from './types.js';
import type { ManagerContext } from './modes/context.js';
import { QuickMode, resolveQuickService } from './modes/quick.js';
import { RemoteMode } from './modes/remote.js';
import { LocalMode } from './modes/local.js';

// Re-exported so existing imports (`from '@myrialabs/tunnelkit'` / `./tunnelkit.js`) keep working.
export { resolveQuickService };

/**
 * Shortcut to the Cloudflare Zero Trust dashboard's Tunnels page. The
 * `?to=/:account/…` form lets Cloudflare resolve the signed-in account itself,
 * so it links straight to your tunnels without needing an account id.
 */
export const CLOUDFLARE_TUNNELS_DASHBOARD_URL = 'https://dash.cloudflare.com/?to=/:account/tunnels';

export interface TunnelKitOptions {
	/** Directory for cert.pem, tunnel credentials, and generated configs. Default: `~/.tunnelkit`. */
	dataDir?: string;
	/** Directory holding the managed cloudflared binary. Default: `~/.tunnelkit/bin`. */
	installDir?: string;
	/** Optional logger; silent when omitted. */
	logger?: Logger;
	/** Quick-tunnel URL timeout in ms. Default: `30000`. */
	quickTimeoutMs?: number;
	/** Remote/local connection timeout in ms. Default: `60000`. */
	connectTimeoutMs?: number;
	/**
	 * Predicate used during name-conflict recovery: return `true` if the given
	 * tunnelId is one your app already tracks, so the manager won't treat it as
	 * an orphan and delete it.
	 *
	 * Default: when a {@link TunnelStore} is configured (the default), `true`
	 * for any `tunnelId` already present in `store.getLocals()`. With
	 * `store: false`, the default is `false`.
	 */
	isTunnelKnown?: (tunnelId: string) => boolean;
	/**
	 * Whether to persist the remote/local tunnels you start, so they can be
	 * restored later (read them back via `tk.store`). Saved under `dataDir` — to
	 * change where, set `dataDir`.
	 *
	 * - **omitted / `true`** (default): auto-save to `<dataDir>/config.json`.
	 * - **`false`**: use a noop store — reads return empty, writes are skipped.
	 * - **a `TunnelStore`** (advanced): use your own instance instead.
	 */
	store?: boolean | TunnelStore;
	/**
	 * Run tunnels detached and record them under `<dataDir>/run/`, so they keep
	 * running when this process exits and a later `TunnelKit` with the same
	 * `dataDir` can `adoptAll()` them. Default: `false` (tunnels end with the process).
	 */
	persistent?: boolean;
	/** Health checks for running tunnels; `false` turns them off. See {@link HealthOptions}. */
	health?: false | HealthOptions;
}

/** Strongly-typed event map for {@link TunnelKit}. */
export interface TunnelKitEvents {
	'status-changed': [tunnels: ActiveTunnel[]];
	'ingress-update': [data: { id: string; ingress: IngressInfo[] }];
	'connection': [data: { id: string; info: ConnectionInfo; status: 'up' | 'down' }];
	'health': [data: { id: string; health: TunnelHealth; previous: TunnelHealth }];
	'recovered': [data: { id: string; previousUrl: string; publicUrl: string }];
}

// Declaration merging: type the inherited EventEmitter methods.
export interface TunnelKit {
	on<K extends keyof TunnelKitEvents>(event: K, listener: (...args: TunnelKitEvents[K]) => void): this;
	once<K extends keyof TunnelKitEvents>(event: K, listener: (...args: TunnelKitEvents[K]) => void): this;
	off<K extends keyof TunnelKitEvents>(event: K, listener: (...args: TunnelKitEvents[K]) => void): this;
	addListener<K extends keyof TunnelKitEvents>(event: K, listener: (...args: TunnelKitEvents[K]) => void): this;
	removeListener<K extends keyof TunnelKitEvents>(event: K, listener: (...args: TunnelKitEvents[K]) => void): this;
	emit<K extends keyof TunnelKitEvents>(event: K, ...args: TunnelKitEvents[K]): boolean;
}

export class TunnelKit extends EventEmitter {
	private readonly dataDir: string;
	private readonly installDir: string;
	private readonly log: Required<Logger>;
	private readonly quickTimeoutMs: number;
	private readonly connectTimeoutMs: number;
	private readonly isTunnelKnown: (tunnelId: string) => boolean;
	private readonly _store: TunnelStore;
	private readonly runState: RunState;

	private readonly certPath: string;
	private readonly defaultCloudflaredCert = join(homedir(), '.cloudflared', 'cert.pem');

	/** Quick tunnels — `tk.quick.start(...)`, `tk.quick.stop(...)`. */
	readonly quick: QuickMode;
	/** Remote (token-based) tunnels — `tk.remote.start(...)`, etc. */
	readonly remote: RemoteMode;
	/** Local (named) tunnels and all account operations — `tk.local.login(...)`, etc. */
	readonly local: LocalMode;
	/** Binary management — `tk.bin.ensure()`, `tk.bin.status()`, `tk.bin.install()`. */
	readonly bin: BinaryManager;

	constructor(options: TunnelKitOptions = {}) {
		super();
		this.dataDir = options.dataDir ?? join(homedir(), '.tunnelkit');
		this.installDir = options.installDir ?? defaultInstallDir();
		this.log = resolveLogger(options.logger);
		this.quickTimeoutMs = options.quickTimeoutMs ?? 30000;
		this.connectTimeoutMs = options.connectTimeoutMs ?? 60000;
		this._store = options.store instanceof TunnelStore
			? options.store
			: options.store === false
				? new TunnelStore({ noop: true })
				: new TunnelStore({ dataDir: this.dataDir, logger: options.logger });
		this.isTunnelKnown = options.isTunnelKnown
			?? ((tunnelId) => this._store.getLocals().some((l) => l.tunnelId === tunnelId));
		this.certPath = join(this.dataDir, 'cert.pem');
		const persistent = options.persistent === true;
		this.runState = new RunState(this.dataDir, persistent);

		const ctx: ManagerContext = {
			dataDir: this.dataDir,
			installDir: this.installDir,
			log: this.log,
			quickTimeoutMs: this.quickTimeoutMs,
			connectTimeoutMs: this.connectTimeoutMs,
			isTunnelKnown: this.isTunnelKnown,
			store: this._store,
			certPath: this.certPath,
			defaultCloudflaredCert: this.defaultCloudflaredCert,
			requireBinary: (onProgress) => this.requireBinary(onProgress),
			emitStatus: () => this.emitStatus(),
			emitIngress: (id, ingress) => void this.emit('ingress-update', { id, ingress }),
			emitConnection: (id, info, status) => {
				this.emit('connection', { id, info, status });
				// The owning mode has already updated its connection tracker, so the
				// fresh count is reflected in list() — re-emit status so consumers that
				// only watch `status-changed` still see connection changes.
				this.emitStatus();
			},
			ensureDataDir: () => this.ensureDataDir(),
			persistent,
			health: resolveHealthOptions(options.health),
			runState: this.runState,
			emitHealth: (id, health, previous) => {
				this.emit('health', { id, health, previous });
				if (health.state !== previous.state) this.emitStatus();
			},
			emitRecovered: (id, previousUrl, publicUrl) => void this.emit('recovered', { id, previousUrl, publicUrl })
		};

		this.quick = new QuickMode(ctx);
		this.remote = new RemoteMode(ctx);
		this.local = new LocalMode(ctx);
		this.bin = new BinaryManager(this.installDir, this.log);
	}

	/**
	 * The persistence store backing auto-save. Read saved tunnels from it (e.g.
	 * to restore on startup): `tk.store.getRemotes()`, `tk.store.getLocals()`.
	 */
	get store(): TunnelStore {
		return this._store;
	}

	/** Resolve a usable binary path or throw {@link CloudflaredMissingError}. */
	private requireBinary(onProgress?: ProgressCallback): string {
		const resolved = resolveCloudflaredBinary(this.installDir);
		if (!resolved) {
			this.log.warn('cloudflared binary not available; call tk.bin.ensure() or install it system-wide');
			throw new CloudflaredMissingError();
		}
		onProgress?.('binary-ready', { path: resolved });
		return resolved;
	}

	private emitStatus(): void {
		this.emit('status-changed', this.list());
	}

	private ensureDataDir(): void {
		if (!existsSync(this.dataDir)) mkdirSync(this.dataDir, { recursive: true });
	}

	// --- Status / lifecycle ---

	/** Snapshot of every tunnel currently managed, across all three modes. */
	list(): ActiveTunnel[] {
		return [...this.quick.snapshot(), ...this.remote.snapshot(), ...this.local.snapshot()];
	}

	/** Stop a single managed tunnel by id, routing to its owning mode. No-op if unknown. */
	async stop(id: string): Promise<void> {
		const tunnel = this.list().find((t) => t.id === id);
		if (!tunnel) return;
		if (tunnel.type === 'quick') await this.quick.stop(id);
		else if (tunnel.type === 'remote') await this.remote.stop(id);
		else await this.local.stop(id);
	}

	/** Stop every managed tunnel. */
	async stopAll(): Promise<void> {
		this.log.log('Stopping all tunnels...');
		await Promise.all([this.quick.stopAll(), this.remote.stopAll(), this.local.stopAll()]);
		this.log.log('All tunnels stopped');
	}

	/**
	 * Let go of every tunnel without stopping it, so the next process can
	 * `adoptAll()` them — for a planned restart. Only persistent tunnels outlive
	 * this process; a non-persistent one ends with it regardless.
	 */
	detachAll(): void {
		this.quick.detachAll();
		this.remote.detachAll();
		this.local.detachAll();
		this.emitStatus();
	}

	/**
	 * Take over the tunnels a previous process left running in this `dataDir`
	 * (persistent mode). A record whose cloudflared is gone is dropped; so is
	 * one whose pid is alive but whose metrics server does not answer — that pid
	 * may belong to another program now, so it is never signalled. Returns the
	 * tunnels taken over.
	 */
	async adoptAll(): Promise<ActiveTunnel[]> {
		const adopted: string[] = [];
		for (const record of this.runState.list()) {
			if (!isPidAlive(record.pid)) {
				this.runState.discard(record);
				continue;
			}
			if ((await readEdgeConnections(record.metricsAddress, 3000)) === null) {
				this.log.warn(`Not adopting ${record.id}: pid ${record.pid} does not answer as its cloudflared`);
				this.runState.remove(record.id);
				continue;
			}
			const mode = record.type === 'quick' ? this.quick : record.type === 'remote' ? this.remote : this.local;
			try {
				if (await mode.adopt(record)) adopted.push(record.id);
			} catch (error) {
				this.log.warn(`Could not adopt ${record.id}:`, error);
			}
		}
		this.runState.pruneLogs([this.quick, this.remote, this.local].flatMap((mode) => mode.logFiles()));
		if (adopted.length > 0) this.emitStatus();
		return this.list().filter((t) => adopted.includes(t.id));
	}

	/**
	 * Start every tunnel that was previously saved to the store (remote and
	 * local). Quick tunnels are ephemeral and never saved, so they are not
	 * restored. Returns the count of tunnels started.
	 *
	 * ```ts
	 * const { remotes, locals } = await tk.restoreAll();
	 * ```
	 */
	async restoreAll(): Promise<{ remotes: number; locals: number }> {
		const remotes = this.store.getRemotes();
		const locals = this.store.getLocals().filter((l) => l.ingress.length > 0);
		await Promise.all([
			...remotes.map((r) => this.remote.start(r)),
			...locals.map((l) => this.local.start(l))
		]);
		return { remotes: remotes.length, locals: locals.length };
	}
}
