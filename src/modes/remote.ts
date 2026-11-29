/**
 * Remote tunnels — dashboard-managed, run from a token.
 *
 * A remote tunnel is created and configured in the Cloudflare Zero Trust
 * dashboard; tunnelkit just runs it from its token. Ingress (which hostnames
 * map to which services) is pushed by Cloudflare at runtime and surfaced via
 * the `ingress-update` event. Reach this through `tk.remote` on a
 * {@link TunnelKit}.
 */

import { PendingStops } from './pending-stops.js';
import { CloudflaredTunnel } from '../cloudflared-tunnel.js';
import type { RunRecord } from '../run-state.js';
import type { ActiveTunnel, IngressInfo, ProgressCallback } from '../types.js';
import { waitForStart, runOptionsFor, wireTunnel, type ManagerContext, type TunnelWiring } from './context.js';

interface RemoteTunnelHandle {
	tunnel: CloudflaredTunnel;
	startedAt: Date;
	id: string;
	name: string;
	ingress: IngressInfo[];
	wiring: TunnelWiring;
}

function firstHostnameUrl(ingress: IngressInfo[]): string {
	const hostname = ingress.find((r) => r.hostname)?.hostname;
	return hostname ? `https://${hostname}` : '';
}

export class RemoteMode {
	private readonly tunnels = new Map<string, RemoteTunnelHandle>();
	private readonly stops = new PendingStops<string>();

	constructor(private readonly ctx: ManagerContext) {}

	async start(
		opts: { id: string; token: string; name?: string; signal?: AbortSignal },
		onProgress?: ProgressCallback
	): Promise<{ ingress: IngressInfo[]; timings: Record<string, number> }> {
		const name = opts.name ?? opts.id;
		onProgress?.('checking-binary');
		const binaryPath = this.ctx.requireBinary(onProgress);
		const timings: Record<string, number> = {};

		await this.stops.wait(opts.id);
		const running = this.tunnels.get(opts.id);
		if (running) {
			return { ingress: running.ingress, timings };
		}

		onProgress?.('starting-tunnel', { name });
		const startTime = Date.now();

		const tunnel = CloudflaredTunnel.withToken(opts.token, binaryPath, await runOptionsFor(this.ctx, opts.id));
		const handle = this.handleFor(tunnel, opts.id, name, new Date());

		onProgress?.('generating-url');

		await waitForStart<void>(tunnel, {
			timeoutMs: this.ctx.connectTimeoutMs,
			timeoutMessage: `Remote tunnel connection timeout (${this.ctx.connectTimeoutMs}ms). Check the token.`,
			failMessage: 'Remote tunnel failed to start. Verify the token.',
			signal: opts.signal,
			attach: (succeed) => tunnel.once('connected', () => succeed())
		});

		timings.tunnelStart = Date.now() - startTime;
		this.tunnels.set(opts.id, handle);
		this.ctx.store.upsertRemote(opts.id, name, opts.token);
		this.record(handle);
		handle.wiring.startHealth();

		this.ctx.log.log(`Remote tunnel started: ${name}`);
		onProgress?.('connected', { timings });
		this.ctx.emitStatus();

		return { ingress: handle.ingress, timings };
	}

	async stop(id: string): Promise<void> {
		const handle = this.tunnels.get(id);
		if (!handle) return this.stops.wait(id);

		handle.wiring.monitor?.stop();
		let stopped: Promise<void> = Promise.resolve();
		try {
			stopped = handle.tunnel.stop();
		} catch (err) {
			this.ctx.log.warn(`Failed to stop remote tunnel ${handle.name}:`, err);
		}
		this.tunnels.delete(id);
		this.ctx.runState.remove(id);
		this.ctx.emitStatus();
		await this.stops.track(id, stopped);
		this.ctx.log.log(`Remote tunnel stopped: ${handle.name}`);
	}

	/** The most recent ingress rules pushed by Cloudflare for a running tunnel. */
	ingress(id: string): IngressInfo[] {
		return this.tunnels.get(id)?.ingress ?? [];
	}

	isActive(id: string): boolean {
		return this.tunnels.has(id);
	}

	/** Log files of the tunnels this mode is running. */
	logFiles(): string[] {
		return [...this.tunnels.values()].flatMap((t) => (t.tunnel.logFile ? [t.tunnel.logFile] : []));
	}

	/** Snapshot of this mode's tunnels for the manager's aggregate `list()`. */
	snapshot(): ActiveTunnel[] {
		const tunnels: ActiveTunnel[] = [];
		for (const handle of this.tunnels.values()) {
			const health = handle.wiring.monitor?.current;
			tunnels.push({
				id: handle.id,
				type: 'remote',
				publicUrl: firstHostnameUrl(handle.ingress),
				startedAt: handle.startedAt.toISOString(),
				name: handle.name,
				ingress: handle.ingress,
				connections: handle.wiring.connections.list(),
				...(health ? { health } : {})
			});
		}
		return tunnels;
	}

	/** Stop every remote tunnel (used by `TunnelKit.stopAll`). */
	async stopAll(): Promise<void> {
		await Promise.all([...this.tunnels.keys()].map((id) => this.stop(id)));
	}

	/** Stop managing every remote tunnel, leaving the processes running (used by `TunnelKit.detachAll`). */
	detachAll(): void {
		for (const handle of this.tunnels.values()) {
			handle.wiring.monitor?.stop();
			handle.tunnel.release();
		}
		this.tunnels.clear();
	}

	/** Take over a remote tunnel a previous process left running; its ingress is replayed from the log. */
	async adopt(record: RunRecord): Promise<boolean> {
		if (this.tunnels.has(record.id)) return false;
		const tunnel = CloudflaredTunnel.adopt({ pid: record.pid, logFile: record.logFile, metricsAddress: record.metricsAddress });
		const handle = this.handleFor(tunnel, record.id, record.name ?? record.id, new Date(record.startedAt));
		this.tunnels.set(record.id, handle);
		await new Promise((resolve) => setTimeout(resolve, 50)); // let the log replay land
		handle.wiring.startHealth();
		this.ctx.log.log(`Remote tunnel adopted: ${handle.name}`);
		return true;
	}

	private handleFor(tunnel: CloudflaredTunnel, id: string, name: string, startedAt: Date): RemoteTunnelHandle {
		const handle: RemoteTunnelHandle = {
			tunnel,
			id,
			name,
			startedAt,
			ingress: [],
			wiring: wireTunnel(this.ctx, {
				id,
				label: `remote:${name}`,
				tunnel,
				publicUrl: () => firstHostnameUrl(handle.ingress),
				isCurrent: () => this.tunnels.get(id)?.tunnel === tunnel,
				onExit: () => this.tunnels.delete(id)
			})
		};
		tunnel.on('config', (data) => {
			if (data.config?.ingress && Array.isArray(data.config.ingress)) {
				handle.ingress = data.config.ingress.map((rule: { hostname?: string; service: string }) => ({
					hostname: rule.hostname,
					service: rule.service
				}));
				this.ctx.log.log(`[remote:${name}] config synced, ${handle.ingress.length} ingress rules`);
				this.ctx.emitIngress(id, handle.ingress);
			}
		});
		return handle;
	}

	private record(handle: RemoteTunnelHandle): void {
		const { tunnel } = handle;
		if (!this.ctx.persistent || !tunnel.pid || !tunnel.logFile || !tunnel.metricsAddress) return;
		this.ctx.runState.save({
			id: handle.id,
			type: 'remote',
			pid: tunnel.pid,
			logFile: tunnel.logFile,
			metricsAddress: tunnel.metricsAddress,
			startedAt: handle.startedAt.toISOString(),
			name: handle.name
		});
	}
}
