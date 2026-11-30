/**
 * Tunnel health — whether a running tunnel is actually reachable.
 *
 * cloudflared's own output is not enough to tell. When the network drops it
 * logs "Failed to dial… Retrying" for as long as the outage lasts and never
 * reports the connection it lost, so a tunnel can look connected while its
 * public URL answers 530. A quick tunnel's hostname can also be withdrawn by
 * Cloudflare while cloudflared stays connected, and the service behind a
 * tunnel can stop while the tunnel itself is fine. Each of these looks the
 * same from the process: nothing happens.
 *
 * So health is read from two places, both independent of the log:
 *
 * - **The edge**: cloudflared's metrics server answers `/ready` with the number
 *   of connections it holds to Cloudflare (200 with ≥ 1, 503 with none).
 * - **The public URL**: a request through Cloudflare to the tunnel's own
 *   hostname, classified by what comes back — 530 (tunnel not connected), a
 *   Cloudflare 502/503/504 (the local service is down), a DNS or network
 *   failure (the hostname is gone), or a real answer. An optional `verify`
 *   lets the caller confirm the answer came from its own service.
 *
 * Library code only: no timers here. {@link HealthMonitor} is driven by the
 * owning mode, which also decides what to do about it (see quick recovery).
 */

import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** What a tunnel's health check concluded. */
export type TunnelHealthState =
	/** Started, not checked yet. */
	| 'starting'
	/** Connected to Cloudflare and answering on its public URL. */
	| 'online'
	/** cloudflared has no connection to Cloudflare and is retrying (usually the network). */
	| 'reconnecting'
	/** Connected, but the local service behind the tunnel does not answer. */
	| 'origin-down'
	/** Connected, but the public URL does not reach this tunnel (hostname gone, or another service answers). */
	| 'unreachable';

export interface TunnelHealth {
	state: TunnelHealthState;
	/** ISO timestamp of when `state` began. */
	since: string;
	/** ISO timestamp of the last completed check; absent before the first. */
	checkedAt?: string;
	/** Connections cloudflared holds to Cloudflare, as its metrics server reports them; `null` when unknown. */
	edgeConnections: number | null;
	/** Human-readable reason for a state other than `online`. */
	detail?: string;
}

/** Context handed to a {@link HealthProbeOptions.verify} callback. */
export interface ProbeContext {
	/** The managed tunnel's id. */
	id: string;
	/** The public URL being probed (without the probe path). */
	publicUrl: string;
}

export interface HealthProbeOptions {
	/** Path requested on the public URL. Default: `/`. */
	path?: string;
	/**
	 * When this machine cannot resolve or reach the public URL, ask public DNS
	 * (DNS-over-HTTPS) where it lives and request it there. A resolver that
	 * cached "no such name" from before the tunnel existed — common for a quick
	 * tunnel probed the moment it starts — would otherwise make a working tunnel
	 * look unreachable, and get it replaced. Default: `true`.
	 */
	publicDns?: boolean;
	/**
	 * Confirm a response came from your own service — for example by serving a
	 * per-process secret at `path` and comparing it. Return `false` and the
	 * tunnel is reported `unreachable`: the hostname answers, but not with you.
	 * Only called for responses that are not a Cloudflare error.
	 */
	verify?: (response: Response, context: ProbeContext) => boolean | Promise<boolean>;
}

export interface HealthOptions {
	/** Time between checks while online, in ms. Default: `30000`. */
	intervalMs?: number;
	/** Time between checks while not online, in ms. Default: `10000`. */
	retryIntervalMs?: number;
	/** Timeout for each request (metrics and public URL), in ms. Default: `10000`. */
	timeoutMs?: number;
	/** Probe the public URL as well as the edge. `false` checks the edge only. Default: enabled. */
	probe?: false | HealthProbeOptions;
	/**
	 * Quick tunnels only: replace a quick tunnel that has been `unreachable` for
	 * this long (ms) with a new one. Its hostname is gone and will not come back,
	 * so the only way to be reachable again is a new URL, reported through the
	 * `recovered` event. `0` turns this off. Default: `0`.
	 */
	quickRecoverAfterMs?: number;
}

/** Health options with every default applied. */
export interface ResolvedHealthOptions {
	intervalMs: number;
	retryIntervalMs: number;
	timeoutMs: number;
	probe: false | HealthProbeOptions;
	quickRecoverAfterMs: number;
}

export function resolveHealthOptions(options: false | HealthOptions | undefined): ResolvedHealthOptions | null {
	if (options === false) return null;
	return {
		intervalMs: options?.intervalMs ?? 30_000,
		retryIntervalMs: options?.retryIntervalMs ?? 10_000,
		timeoutMs: options?.timeoutMs ?? 10_000,
		probe: options?.probe === false ? false : (options?.probe ?? {}),
		quickRecoverAfterMs: options?.quickRecoverAfterMs ?? 0
	};
}

/** What the public URL said, before it is combined with the edge. */
export type ProbeOutcome =
	| { kind: 'ok' }
	| { kind: 'tunnel-down'; detail: string }
	| { kind: 'origin-down'; detail: string }
	| { kind: 'unreachable'; detail: string };

/**
 * Classify a response from a tunnel's public URL. Pure, so the rules can be
 * tested without a network: Cloudflare answers 530 when no connector holds the
 * tunnel and a 502/503/504 of its own when cloudflared cannot reach the local
 * service; anything else came from the service itself.
 */
export function classifyResponse(status: number, server: string | null): ProbeOutcome {
	const fromCloudflare = (server ?? '').toLowerCase().includes('cloudflare');
	if (status === 530) return { kind: 'tunnel-down', detail: 'Cloudflare reports the tunnel is not connected (530)' };
	if (fromCloudflare && (status === 502 || status === 503 || status === 504)) {
		return { kind: 'origin-down', detail: `The service behind the tunnel is not answering (${status})` };
	}
	return { kind: 'ok' };
}

/** DNS-over-HTTPS endpoints, asked in order. Both answer the JSON form. */
const DOH_ENDPOINTS = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'];

/** What public DNS says about a hostname: its IPv4 addresses, `missing` (NXDOMAIN), or `null` when no resolver answered. */
export type PublicDnsAnswer = { addresses: string[] } | 'missing' | null;

/**
 * Resolve `hostname` through public DNS, bypassing this machine's resolver.
 * Never throws.
 */
export async function resolvePublicly(hostname: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<PublicDnsAnswer> {
	for (const endpoint of DOH_ENDPOINTS) {
		try {
			const response = await fetchImpl(`${endpoint}?name=${encodeURIComponent(hostname)}&type=A`, {
				headers: { accept: 'application/dns-json' },
				signal: AbortSignal.timeout(timeoutMs)
			});
			if (!response.ok) continue;
			const body = (await response.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
			if (body.Status === 3) return 'missing';
			if (body.Status !== 0) continue;
			const addresses = (body.Answer ?? []).filter((answer) => answer.type === 1).map((answer) => answer.data);
			return addresses.length > 0 ? { addresses } : 'missing';
		} catch {
			// Next resolver.
		}
	}
	return null;
}

/** GET `url` from `address` directly — TLS still verified against the URL's own hostname. */
async function requestAt(url: URL, address: string, timeoutMs: number): Promise<Response> {
	const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
	return new Promise((resolve, reject) => {
		const req = request({
			host: address,
			port: url.port || undefined,
			path: `${url.pathname}${url.search}`,
			method: 'GET',
			servername: url.hostname,
			headers: { host: url.host, 'cache-control': 'no-cache' },
			timeout: timeoutMs
		}, (res: IncomingMessage) => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('end', () => {
				const headers = new Headers();
				for (const [name, value] of Object.entries(res.headers)) {
					if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
				}
				const status = res.statusCode ?? 0;
				// Response forbids a body on these statuses.
				const body = [101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
				resolve(new Response(body, { status, headers }));
			});
			res.on('error', reject);
		});
		req.on('timeout', () => req.destroy(new Error('timed out')));
		req.on('error', reject);
		req.end();
	});
}

function isIpAddress(hostname: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

/** Request the public URL and classify the result. Never throws. */
export async function probePublicUrl(
	publicUrl: string,
	options: HealthProbeOptions,
	context: ProbeContext,
	timeoutMs: number
): Promise<ProbeOutcome> {
	let response: Response;
	const url = new URL(options.path ?? '/', publicUrl);
	try {
		response = await fetch(url.toString(), {
			method: 'GET',
			redirect: 'manual',
			headers: { 'cache-control': 'no-cache' },
			signal: AbortSignal.timeout(timeoutMs)
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const unreachable: ProbeOutcome = { kind: 'unreachable', detail: `The public URL could not be reached (${reason})` };
		// This machine's resolver may be the only thing that cannot find it.
		if (options.publicDns === false || isIpAddress(url.hostname)) return unreachable;
		const answer = await resolvePublicly(url.hostname, timeoutMs);
		if (answer === 'missing') return { kind: 'unreachable', detail: `${url.hostname} no longer exists in public DNS` };
		if (!answer) return unreachable;
		try {
			response = await requestAt(url, answer.addresses[0], timeoutMs);
		} catch {
			return unreachable;
		}
	}
	const outcome = classifyResponse(response.status, response.headers.get('server'));
	if (outcome.kind !== 'ok') {
		await response.body?.cancel().catch(() => {});
		return outcome;
	}
	if (!options.verify) {
		await response.body?.cancel().catch(() => {});
		return outcome;
	}
	try {
		if (await options.verify(response, context)) return outcome;
		return { kind: 'unreachable', detail: 'The public URL answers, but not from this service' };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { kind: 'unreachable', detail: `The public URL answer could not be verified (${reason})` };
	}
}

/** Edge connections as cloudflared's metrics server reports them; `null` when it does not answer. */
export async function readEdgeConnections(metricsAddress: string, timeoutMs: number): Promise<number | null> {
	try {
		const response = await fetch(`http://${metricsAddress}/ready`, { signal: AbortSignal.timeout(timeoutMs) });
		const body = (await response.json()) as { readyConnections?: unknown };
		return typeof body.readyConnections === 'number' ? body.readyConnections : null;
	} catch {
		return null;
	}
}

/** The quick tunnel hostname cloudflared's metrics server reports; `null` when it does not. */
export async function readQuickHostname(metricsAddress: string, timeoutMs: number): Promise<string | null> {
	try {
		const response = await fetch(`http://${metricsAddress}/quicktunnel`, { signal: AbortSignal.timeout(timeoutMs) });
		const body = (await response.json()) as { hostname?: unknown };
		return typeof body.hostname === 'string' && body.hostname ? body.hostname : null;
	} catch {
		return null;
	}
}

/** One check's inputs, as {@link nextHealth} combines them. */
export interface HealthReading {
	/** Edge connections, or `null` when the metrics server did not answer. */
	edge: number | null;
	/** Connections cloudflared's log shows; used when `edge` is unknown. */
	loggedConnections: number;
	/** The public URL's outcome, or `null` when it was not probed. */
	probe: ProbeOutcome | null;
}

/** Consecutive failed checks before an `online` tunnel is reported as anything else. */
export const FAILURES_BEFORE_DEGRADED = 2;

/**
 * How long a new tunnel may go without an edge connection and still count as
 * `starting`. cloudflared prints its URL (and opens its metrics server) before
 * its first connection is registered, so the first checks routinely see none.
 */
export const STARTING_GRACE_MS = 60_000;

/**
 * Fold one reading into the current health. Pure.
 *
 * Losing the edge is reported at once — cloudflared said so itself. A public
 * URL that fails while the edge is up is only believed on the second check in
 * a row, so one dropped request does not flip a healthy tunnel.
 */
export function nextHealth(
	current: TunnelHealth,
	reading: HealthReading,
	failures: number,
	now: Date = new Date()
): { health: TunnelHealth; failures: number } {
	const edge = reading.edge ?? reading.loggedConnections;
	const checkedAt = now.toISOString();
	const at = (state: TunnelHealthState, detail?: string): TunnelHealth => ({
		state,
		since: state === current.state ? current.since : checkedAt,
		checkedAt,
		edgeConnections: reading.edge,
		...(detail ? { detail } : {})
	});

	if (edge === 0) {
		if (current.state === 'starting' && now.getTime() - Date.parse(current.since) < STARTING_GRACE_MS) {
			return { health: { ...current, checkedAt, edgeConnections: reading.edge }, failures: 0 };
		}
		return { health: at('reconnecting', 'cloudflared has no connection to Cloudflare and is retrying'), failures: 0 };
	}

	const probe = reading.probe;
	if (!probe || probe.kind === 'ok') return { health: at('online'), failures: 0 };

	const state: TunnelHealthState = probe.kind === 'origin-down' ? 'origin-down' : probe.kind === 'tunnel-down' ? 'reconnecting' : 'unreachable';
	const count = failures + 1;
	if (current.state === 'online' && count < FAILURES_BEFORE_DEGRADED) {
		return { health: { ...current, checkedAt, edgeConnections: reading.edge }, failures: count };
	}
	return { health: at(state, probe.detail), failures: count };
}

export function initialHealth(now: Date = new Date()): TunnelHealth {
	return { state: 'starting', since: now.toISOString(), edgeConnections: null };
}

export interface HealthMonitorOptions {
	id: string;
	options: ResolvedHealthOptions;
	metricsAddress: string;
	/** Current public URL; empty while unknown (a remote tunnel before its ingress arrives). */
	publicUrl: () => string;
	/** Connections cloudflared's log shows, the fallback when its metrics server does not answer. */
	loggedConnections: () => number;
	/** Called with every new health, whether or not the state changed. */
	onHealth: (health: TunnelHealth, previous: TunnelHealth) => void;
}

/**
 * Periodic health checks for one tunnel. Started by the owning mode once the
 * tunnel is up and stopped with it; timers are unref'd so a monitor never
 * keeps a process alive on its own.
 */
export class HealthMonitor {
	private health: TunnelHealth = initialHealth();
	private failures = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running = false;
	private disposed = false;
	private checking: Promise<void> | null = null;

	constructor(private readonly config: HealthMonitorOptions) {}

	get current(): TunnelHealth {
		return this.health;
	}

	start(): void {
		if (this.running || this.disposed) return;
		this.running = true;
		this.schedule(0);
	}

	stop(): void {
		this.running = false;
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** Run a check now (also re-arms the schedule). Resolves when it has finished. */
	async checkNow(): Promise<TunnelHealth> {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		await this.check();
		if (this.running) this.schedule(this.delay());
		return this.health;
	}

	private delay(): number {
		const { intervalMs, retryIntervalMs } = this.config.options;
		return this.health.state === 'online' ? intervalMs : retryIntervalMs;
	}

	private schedule(ms: number): void {
		if (!this.running) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.check().finally(() => this.schedule(this.delay()));
		}, ms);
		this.timer.unref?.();
	}

	private check(): Promise<void> {
		if (!this.checking) {
			this.checking = this.read().finally(() => {
				this.checking = null;
			});
		}
		return this.checking;
	}

	private async read(): Promise<void> {
		const { options, metricsAddress, id } = this.config;
		const edge = await readEdgeConnections(metricsAddress, options.timeoutMs);
		const loggedConnections = this.config.loggedConnections();
		const publicUrl = this.config.publicUrl();
		const edgeUp = (edge ?? loggedConnections) > 0;
		const probe = edgeUp && options.probe && publicUrl
			? await probePublicUrl(publicUrl, options.probe, { id, publicUrl }, options.timeoutMs)
			: null;
		if (this.disposed) return;
		const previous = this.health;
		const next = nextHealth(previous, { edge, loggedConnections, probe }, this.failures);
		this.health = next.health;
		this.failures = next.failures;
		this.config.onHealth(this.health, previous);
	}
}
