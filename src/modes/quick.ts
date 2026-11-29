/**
 * Quick tunnels — random `*.trycloudflare.com` URL, no account needed.
 *
 * The simplest mode: point it at a local port or service URL and get a public
 * URL back. Quick tunnels are never saved to the store. Reach this through
 * `tk.quick` on a {@link TunnelKit}.
 *
 * A quick tunnel's hostname belongs to its cloudflared process and is not
 * guaranteed to last: Cloudflare can withdraw it, and a new process gets a new
 * one. With `quickRecoverAfterMs` set, a tunnel that has been unreachable that
 * long is replaced by a new process for the same service, under the same id,
 * and the new URL is announced through the manager's `recovered` event.
 */

import { rmSync } from 'fs';
import { PendingStops } from './pending-stops.js';
import { CloudflaredTunnel } from '../cloudflared-tunnel.js';
import { readQuickHostname, type TunnelHealth } from '../health.js';
import type { RunRecord } from '../run-state.js';
import type { ActiveTunnel, ProgressCallback } from '../types.js';
import { waitForStart, runOptionsFor, wireTunnel, type ManagerContext, type TunnelWiring } from './context.js';

/**
 * Resolve a quick-tunnel target into a service URL. A bare port number
 * (`3000` or `"3000"`) is shorthand for `http://localhost:3000`; anything else
 * is treated as a full service URL and passed through unchanged.
 */
export function resolveQuickService(service: string | number): string {
	const raw = typeof service === 'number' ? String(service) : service.trim();
	if (/^\d+$/.test(raw)) {
		const port = Number(raw);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`Invalid port "${raw}". Expected a number between 1 and 65535, or a full service URL.`);
		}
		return `http://localhost:${port}`;
	}
	if (!raw) throw new Error('A quick tunnel requires a port or service URL.');
	return raw;
}

interface QuickTunnelHandle {
	tunnel: CloudflaredTunnel;
	startedAt: Date;
	publicUrl: string;
	service: string;
	autoStopMinutes: number;
	autoStopTimer?: ReturnType<typeof setTimeout>;
	wiring: TunnelWiring;
	recovering?: boolean;
	/** Recoveries in a row that did not bring the tunnel back online. */
	recoveries?: number;
}

/** Longest wait between recoveries that keep failing. */
export const MAX_RECOVERY_DELAY_MS = 30 * 60 * 1000;

/**
 * How long an unreachable quick tunnel waits before its next recovery: the
 * configured delay, doubled for every recovery in a row that did not help, up
 * to {@link MAX_RECOVERY_DELAY_MS}. A new URL fixes a hostname Cloudflare has
 * withdrawn, but not a service that answers wrongly — that must not turn into
 * a new URL every half minute.
 */
export function recoveryDelay(baseMs: number, failedRecoveries: number): number {
	return Math.min(baseMs * 2 ** failedRecoveries, Math.max(baseMs, MAX_RECOVERY_DELAY_MS));
}

export class QuickMode {
	private readonly tunnels = new Map<string, QuickTunnelHandle>();
	private readonly stops = new PendingStops<string>();

	constructor(private readonly ctx: ManagerContext) {}

	async start(
		opts: { service: string | number; autoStopMinutes?: number; signal?: AbortSignal },
		onProgress?: ProgressCallback
	): Promise<{ id: string; service: string; publicUrl: string; timings: Record<string, number> }> {
		const service = resolveQuickService(opts.service);
		const id = `quick:${service}`;
		const autoStopMinutes = opts.autoStopMinutes ?? 0;
		onProgress?.('checking-binary');
		const binaryPath = this.ctx.requireBinary(onProgress);
		const timings: Record<string, number> = {};

		await this.stops.wait(service);
		const existing = this.tunnels.get(service);
		if (existing) {
			return { id, service, publicUrl: existing.publicUrl, timings };
		}

		onProgress?.('starting-tunnel', { service });
		const startTime = Date.now();

		const tunnel = CloudflaredTunnel.quick(service, binaryPath, await runOptionsFor(this.ctx, id));
		// Filled in once the URL is known; the wiring reads it from here.
		const current: { handle?: QuickTunnelHandle } = {};
		const wiring = this.wire(service, tunnel, () => current.handle?.publicUrl ?? '');

		onProgress?.('generating-url');

		const publicUrl = await this.waitForUrl(tunnel, service, opts.signal);
		timings.tunnelStart = Date.now() - startTime;

		const handle: QuickTunnelHandle = {
			tunnel,
			publicUrl,
			service,
			startedAt: new Date(),
			autoStopMinutes,
			autoStopTimer: this.autoStop(service, autoStopMinutes * 60 * 1000),
			wiring
		};
		current.handle = handle;
		this.tunnels.set(service, handle);
		this.record(handle);
		wiring.startHealth();

		this.ctx.log.log(`Quick tunnel started for ${service}: ${publicUrl}`);
		onProgress?.('connected', { publicUrl, timings });
		this.ctx.emitStatus();

		return { id, service, publicUrl, timings };
	}

	async stop(service: string | number): Promise<void> {
		const key = resolveQuickService(
			typeof service === 'string' && service.startsWith('quick:') ? service.slice('quick:'.length) : service
		);
		const instance = this.tunnels.get(key);
		if (!instance) return this.stops.wait(key);

		if (instance.autoStopTimer) clearTimeout(instance.autoStopTimer);
		instance.wiring.monitor?.stop();
		let stopped: Promise<void> = Promise.resolve();
		try {
			stopped = instance.tunnel.stop();
		} catch (err) {
			this.ctx.log.warn(`Failed to stop quick tunnel for ${key}:`, err);
		}
		this.tunnels.delete(key);
		this.ctx.runState.remove(`quick:${key}`);
		this.ctx.emitStatus();
		await this.stops.track(key, stopped);
		this.ctx.log.log(`Quick tunnel stopped for ${key}`);
	}

	/** Whether a quick tunnel is running for the given port/service. */
	isActive(service: string | number): boolean {
		return this.tunnels.has(resolveQuickService(service));
	}

	/** Log files of the tunnels this mode is running. */
	logFiles(): string[] {
		return [...this.tunnels.values()].flatMap((t) => (t.tunnel.logFile ? [t.tunnel.logFile] : []));
	}

	/** Snapshot of this mode's tunnels for the manager's aggregate `list()`. */
	snapshot(): ActiveTunnel[] {
		const tunnels: ActiveTunnel[] = [];
		for (const [service, instance] of this.tunnels) {
			const health = instance.wiring.monitor?.current;
			tunnels.push({
				id: `quick:${service}`,
				type: 'quick',
				service,
				publicUrl: instance.publicUrl,
				startedAt: instance.startedAt.toISOString(),
				autoStopMinutes: instance.autoStopMinutes,
				connections: instance.wiring.connections.list(),
				...(health ? { health } : {})
			});
		}
		return tunnels;
	}

	/** Stop every quick tunnel (used by `TunnelKit.stopAll`). */
	async stopAll(): Promise<void> {
		await Promise.all([...this.tunnels.keys()].map((service) => this.stop(service)));
	}

	/** Stop managing every quick tunnel, leaving the processes running (used by `TunnelKit.detachAll`). */
	detachAll(): void {
		for (const instance of this.tunnels.values()) {
			if (instance.autoStopTimer) clearTimeout(instance.autoStopTimer);
			instance.wiring.monitor?.stop();
			instance.tunnel.release();
		}
		this.tunnels.clear();
	}

	/**
	 * Take over a quick tunnel a previous process left running (see
	 * `TunnelKit.adoptAll`). Resolves `false` if it could not be taken over.
	 */
	async adopt(record: RunRecord): Promise<boolean> {
		const service = record.service;
		if (!service || this.tunnels.has(service)) return false;

		const tunnel = CloudflaredTunnel.adopt({ pid: record.pid, logFile: record.logFile, metricsAddress: record.metricsAddress });
		const current: { handle?: QuickTunnelHandle } = {};
		let replayedUrl = '';
		tunnel.on('url', (url) => {
			if (!url.includes('api.trycloudflare.com')) replayedUrl = url;
		});
		const wiring = this.wire(service, tunnel, () => current.handle?.publicUrl ?? '');

		const hostname = await readQuickHostname(record.metricsAddress, 3000);
		await new Promise((resolve) => setTimeout(resolve, 50)); // let the log replay land
		const publicUrl = hostname ? `https://${hostname}` : replayedUrl;
		if (!publicUrl) {
			tunnel.release();
			return false;
		}

		const startedAt = new Date(record.startedAt);
		const autoStopMinutes = record.autoStopMinutes ?? 0;
		const remainingMs = autoStopMinutes > 0 ? autoStopMinutes * 60 * 1000 - (Date.now() - startedAt.getTime()) : 0;
		const handle: QuickTunnelHandle = {
			tunnel,
			publicUrl,
			service,
			startedAt,
			autoStopMinutes,
			autoStopTimer: this.autoStop(service, autoStopMinutes > 0 ? Math.max(remainingMs, 1) : 0),
			wiring
		};
		current.handle = handle;
		this.tunnels.set(service, handle);
		wiring.startHealth();
		this.ctx.log.log(`Quick tunnel adopted for ${service}: ${publicUrl}`);
		return true;
	}

	private wire(service: string, tunnel: CloudflaredTunnel, publicUrl: () => string): TunnelWiring {
		return wireTunnel(this.ctx, {
			id: `quick:${service}`,
			label: `quick:${service}`,
			tunnel,
			publicUrl,
			isCurrent: () => this.tunnels.get(service)?.tunnel === tunnel,
			onExit: () => {
				const instance = this.tunnels.get(service);
				if (instance?.autoStopTimer) clearTimeout(instance.autoStopTimer);
				this.tunnels.delete(service);
			},
			onHealth: (health) => this.maybeRecover(service, health)
		});
	}

	private waitForUrl(tunnel: CloudflaredTunnel, service: string, signal?: AbortSignal): Promise<string> {
		return waitForStart<string>(tunnel, {
			timeoutMs: this.ctx.quickTimeoutMs,
			timeoutMessage: `Tunnel connection timeout (${this.ctx.quickTimeoutMs}ms). Is ${service} reachable?`,
			failMessage: `Tunnel failed to start for ${service}.`,
			signal,
			// The first non-API trycloudflare URL is the public hostname.
			attach: (succeed) => tunnel.on('url', (url) => {
				if (!url.includes('api.trycloudflare.com')) succeed(url);
			})
		});
	}

	private autoStop(service: string, afterMs: number): ReturnType<typeof setTimeout> | undefined {
		if (afterMs <= 0) return undefined;
		const timer = setTimeout(() => {
			this.ctx.log.log(`Auto-stopping quick tunnel for ${service}`);
			void this.stop(service);
		}, afterMs);
		timer.unref?.();
		return timer;
	}

	private record(handle: QuickTunnelHandle): void {
		const { tunnel } = handle;
		if (!this.ctx.persistent || !tunnel.pid || !tunnel.logFile || !tunnel.metricsAddress) return;
		this.ctx.runState.save({
			id: `quick:${handle.service}`,
			type: 'quick',
			pid: tunnel.pid,
			logFile: tunnel.logFile,
			metricsAddress: tunnel.metricsAddress,
			startedAt: handle.startedAt.toISOString(),
			service: handle.service,
			autoStopMinutes: handle.autoStopMinutes
		});
	}

	private maybeRecover(service: string, health: TunnelHealth): void {
		const baseMs = this.ctx.health?.quickRecoverAfterMs ?? 0;
		const instance = this.tunnels.get(service);
		if (baseMs <= 0 || !instance) return;
		if (health.state === 'online') {
			instance.recoveries = 0;
			return;
		}
		if (health.state !== 'unreachable') return;
		if (Date.now() - Date.parse(health.since) < recoveryDelay(baseMs, instance.recoveries ?? 0)) return;
		void this.recover(service);
	}

	/**
	 * Replace an unreachable quick tunnel with a new process for the same
	 * service. The old one keeps running until the new one has its URL, so a
	 * failed attempt leaves things as they were (and is retried on a later check).
	 */
	private async recover(service: string): Promise<void> {
		const previous = this.tunnels.get(service);
		if (!previous || previous.recovering) return;
		previous.recovering = true;
		const id = `quick:${service}`;
		this.ctx.log.warn(`[${id}] unreachable at ${previous.publicUrl}; starting a new quick tunnel`);
		try {
			const binaryPath = this.ctx.requireBinary();
			const tunnel = CloudflaredTunnel.quick(service, binaryPath, await runOptionsFor(this.ctx, id));
			const current: { handle?: QuickTunnelHandle } = {};
			const wiring = this.wire(service, tunnel, () => current.handle?.publicUrl ?? '');
			const publicUrl = await this.waitForUrl(tunnel, service);

			if (this.tunnels.get(service) !== previous) {
				// Stopped (or replaced) meanwhile: this one is not wanted any more.
				await tunnel.stop();
				return;
			}
			const next: QuickTunnelHandle = {
				...previous,
				tunnel,
				publicUrl,
				wiring,
				recovering: false,
				recoveries: (previous.recoveries ?? 0) + 1
			};
			current.handle = next;
			this.tunnels.set(service, next);
			previous.wiring.monitor?.stop();
			const oldLog = previous.tunnel.logFile;
			void previous.tunnel.stop().then(() => {
				if (oldLog) rmSync(oldLog, { force: true });
			});
			this.record(next);
			wiring.startHealth();
			this.ctx.log.log(`[${id}] recovered: ${previous.publicUrl} → ${publicUrl}`);
			this.ctx.emitRecovered(id, previous.publicUrl, publicUrl);
			this.ctx.emitStatus();
		} catch (error) {
			this.ctx.log.warn(`[${id}] recovery failed:`, error);
			previous.recovering = false;
		}
	}
}
