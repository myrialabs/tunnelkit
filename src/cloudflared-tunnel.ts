/**
 * CloudflaredTunnel
 *
 * Low-level EventEmitter wrapper around a `cloudflared` child process — a typed,
 * dependency-free replacement for the `Tunnel` class from the `cloudflared` npm
 * package, extended with login / create / delete / route-dns / list commands.
 *
 * Two ways to run it:
 *
 * - **Piped** (the default): cloudflared's output is read from its stderr, and
 *   it ends with this process as any child would.
 * - **With a log file** (`logFile` option): cloudflared also writes JSON log
 *   lines to that file, and the tunnel reads its state from there. With
 *   `detached`, nothing ties it to this process any more — it keeps running
 *   when this process exits, and a later process can {@link CloudflaredTunnel.adopt}
 *   it: replaying the file from the start rebuilds its URL, ingress and
 *   connections. `metricsAddress` starts cloudflared's metrics server, whose
 *   `/ready` is the reliable answer to "is it connected" (see `health.ts`).
 *
 * Events:
 * - 'url'          (url: string)                            TryCloudflare URL (or ingress hostname)
 * - 'connected'    (info: ConnectionInfo)                   Connection established
 * - 'disconnected' (info: ConnectionInfo)                   Connection lost
 * - 'config'       ({ config, version })                    Config update (remote/token tunnels)
 * - 'error'        (error: Error)                           Error occurred
 * - 'exit'         (code, signal)                           Process exited
 * - 'stdout'       (data: string)                           Raw stdout
 * - 'stderr'       (data: string)                           Raw stderr
 *
 * Most callers should use {@link TunnelKit} rather than this class
 * directly. A `binaryPath` can be supplied to every factory/command; when
 * omitted, the binary is resolved from the default install dir or `$PATH`.
 */

import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, writeFileSync, chmodSync, openSync, readSync, closeSync, fstatSync, readFileSync } from 'fs';
import { tmpdir, platform } from 'os';
import { dirname, join } from 'path';
import { resolveCloudflaredBinary } from './binary.js';

export class CloudflaredMissingError extends Error {
	constructor() {
		super(
			'cloudflared binary not found. Call ensureBinary() to download it, or install cloudflared system-wide so it is on your PATH.'
		);
		this.name = 'CloudflaredMissingError';
	}
}

function requireBinary(binaryPath?: string): string {
	if (binaryPath) {
		if (existsSync(binaryPath)) return binaryPath;
		throw new CloudflaredMissingError();
	}
	const resolved = resolveCloudflaredBinary();
	if (!resolved) throw new CloudflaredMissingError();
	return resolved;
}

// --- Output parsing regexes (cloudflared log format) ---

const CONN_REGEX = /connection[= ]([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const IP_REGEX = /ip=([0-9.]+)/;
const LOCATION_REGEX = /location=([A-Za-z0-9]+)/;
const INDEX_REGEX = /connIndex=(\d)/;
const TRYCLOUDFLARE_REGEX = /https:\/\/([a-z0-9-]+)\.trycloudflare\.com/;
const CONFIG_REGEX = /\bconfig="(.+?)" version=(\d+)/;
/** Log messages that mean the connection on that `connIndex` is gone (cloudflared does not always say so). */
const CONNECTION_LOST_REGEX = /terminated|unregistered tunnel connection|retrying connection|failed to dial|connection.*(?:lost|closed)|lost connection/i;

export interface ConnectionInfo {
	id: string;
	ip: string;
	location: string;
}

export interface LoginHandle {
	process: ChildProcess;
	cancel: () => void;
}

export interface LoginCallbacks {
	onUrl: (url: string) => void;
	onComplete: () => void;
	onError: (message: string) => void;
}

export interface LoginOptions {
	/** Prevent cloudflared from auto-opening a browser. Default: `true`. */
	preventBrowserOpen?: boolean;
	/** Explicit binary path; resolved automatically when omitted. */
	binaryPath?: string;
}

export interface CreateTunnelOptions {
	/** Custom path for the credentials file output. */
	credentialsFile?: string;
	/** Base64-encoded tunnel secret (must decode to >= 32 bytes). */
	secret?: string;
	/** Custom path for the origin certificate. */
	origincert?: string;
	binaryPath?: string;
}

export interface CreateTunnelResult {
	tunnelId: string;
	credentialsFile: string;
	output: string;
}

export interface DeleteTunnelOptions {
	/** Force delete even if the tunnel has active connections. Default: `false`. */
	force?: boolean;
	credentialsFile?: string;
	origincert?: string;
	binaryPath?: string;
}

export interface DeleteTunnelResult {
	output: string;
}

export interface RouteDnsOptions {
	/** Overwrite an existing DNS record for this hostname. Default: `false`. */
	overwriteDns?: boolean;
	origincert?: string;
	binaryPath?: string;
}

export interface RouteDnsResult {
	alreadyExists: boolean;
	output: string;
}

export interface ListTunnelsOptions {
	origincert?: string;
	binaryPath?: string;
}

export interface TunnelListEntry {
	id: string;
	name: string;
	connections: unknown[];
}

type OutputHandler = (output: string, tunnel: CloudflaredTunnel) => void;

/** How a tunnel process is run — see the module comment. */
export interface CloudflaredRunOptions {
	/** Have cloudflared write JSON log lines here and read the tunnel's state from it. Truncated at start. */
	logFile?: string;
	/** `host:port` for cloudflared's metrics server (`--metrics`), e.g. `127.0.0.1:20241`. */
	metricsAddress?: string;
	/** Run in a process group of its own with no pipes, so it outlives this process. Requires `logFile`. */
	detached?: boolean;
}

/** A cloudflared process started earlier — possibly by another process — to {@link CloudflaredTunnel.adopt}. */
export interface AdoptHandle {
	pid: number;
	logFile: string;
	metricsAddress?: string;
}

/** How often a log file and an adopted pid are polled (ms). */
const POLL_MS = 250;
const PID_POLL_MS = 2000;

/**
 * Whether `pid` is a running process (one we may not signal counts as
 * running). A zombie does not: it has exited and only waits for its parent to
 * collect it, which for an adopted process is whatever init the system has —
 * in a container without one, never. Signalling it still succeeds, so on Linux
 * its state is read from /proc.
 */
export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
	if (platform() === 'linux') {
		try {
			// "pid (comm) S …" — comm may contain spaces and parentheses, so read after the last ')'.
			const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
			const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
			if (state === 'Z' || state === 'X') return false;
		} catch {
			// Gone between the two checks, or /proc unavailable: trust the signal.
		}
	}
	return true;
}

/** Global `cloudflared tunnel` flags for {@link CloudflaredRunOptions}, inserted right after `tunnel`. */
function runFlags(options: CloudflaredRunOptions): string[] {
	const flags: string[] = [];
	if (options.metricsAddress) flags.push('--metrics', options.metricsAddress);
	if (options.logFile) flags.push('--logfile', options.logFile);
	return flags;
}

/**
 * Follow a growing file line by line, from the start. Polled rather than
 * watched: file watching drops events under bursts on some runtimes, and a
 * quarter-second delay is nothing next to a tunnel's own timings.
 */
class LogFollower {
	private offset = 0;
	private partial = '';
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly path: string, private readonly onLine: (line: string) => void) {}

	start(): void {
		this.read();
		this.timer = setInterval(() => this.read(), POLL_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.read();
	}

	private read(): void {
		let fd: number;
		try {
			fd = openSync(this.path, 'r');
		} catch {
			return;
		}
		try {
			const size = fstatSync(fd).size;
			if (size < this.offset) {
				// Truncated underneath us: start over.
				this.offset = 0;
				this.partial = '';
			}
			if (size === this.offset) return;
			const buffer = Buffer.alloc(size - this.offset);
			const read = readSync(fd, buffer, 0, buffer.length, this.offset);
			this.offset += read;
			const lines = (this.partial + buffer.subarray(0, read).toString('utf8')).split('\n');
			this.partial = lines.pop() ?? '';
			for (const line of lines) if (line.trim()) this.onLine(line);
		} finally {
			closeSync(fd);
		}
	}
}

/** Strongly-typed event map for {@link CloudflaredTunnel}. */
export interface CloudflaredTunnelEvents {
	url: [url: string];
	connected: [info: ConnectionInfo];
	disconnected: [info: ConnectionInfo];
	config: [data: { config: any; version: number }];
	error: [error: Error];
	exit: [code: number | null, signal: NodeJS.Signals | null];
	stdout: [data: string];
	stderr: [data: string];
}

// Declaration merging: give the EventEmitter methods precise types without
// reimplementing them.
export interface CloudflaredTunnel {
	on<K extends keyof CloudflaredTunnelEvents>(event: K, listener: (...args: CloudflaredTunnelEvents[K]) => void): this;
	once<K extends keyof CloudflaredTunnelEvents>(event: K, listener: (...args: CloudflaredTunnelEvents[K]) => void): this;
	off<K extends keyof CloudflaredTunnelEvents>(event: K, listener: (...args: CloudflaredTunnelEvents[K]) => void): this;
	addListener<K extends keyof CloudflaredTunnelEvents>(event: K, listener: (...args: CloudflaredTunnelEvents[K]) => void): this;
	removeListener<K extends keyof CloudflaredTunnelEvents>(event: K, listener: (...args: CloudflaredTunnelEvents[K]) => void): this;
	emit<K extends keyof CloudflaredTunnelEvents>(event: K, ...args: CloudflaredTunnelEvents[K]): boolean;
}

/** How long `stop()` lets cloudflared drain before killing it (ms). */
export const DEFAULT_STOP_GRACE_MS = 5000;

export class CloudflaredTunnel extends EventEmitter {
	private _process: ChildProcess | null = null;
	private _pid: number | undefined;
	private readonly options: CloudflaredRunOptions;
	private outputHandlers: OutputHandler[] = [];
	private connections: (ConnectionInfo | undefined)[] = [];
	private follower: LogFollower | null = null;
	private pidWatch: ReturnType<typeof setInterval> | null = null;
	private exited = false;

	constructor(args: string[], binaryPath?: string, options: CloudflaredRunOptions = {}) {
		super();
		if (options.detached && !options.logFile) throw new Error('A detached tunnel needs a logFile');
		this.options = options;
		this.setupDefaultHandlers();
		this.setupEventRouting();
		if (args.length === 0) return; // adopt() fills the process in.
		const [command, ...rest] = args;
		const full = command === 'tunnel' ? [command, ...runFlags(options), ...rest] : args;
		if (options.logFile) {
			mkdirSync(dirname(options.logFile), { recursive: true });
			writeFileSync(options.logFile, '');
		}
		this._process = this.createProcess(full, binaryPath);
		this._pid = this._process.pid;
		this.followLog();
	}

	/**
	 * Reattach to a cloudflared started earlier with a log file — by this
	 * process or one before it. Its log is replayed from the start, so URL,
	 * ingress and connections come back as they are; `exit` fires when the pid
	 * goes away. Check that the pid is still that cloudflared first (its metrics
	 * server answering is a good test): a pid can be reused. Attach listeners
	 * in the same tick: the replay starts right after.
	 */
	static adopt(handle: AdoptHandle): CloudflaredTunnel {
		const tunnel = new CloudflaredTunnel([], undefined, {
			logFile: handle.logFile,
			metricsAddress: handle.metricsAddress,
			detached: true
		});
		tunnel._pid = handle.pid;
		// After the caller has attached its listeners: the replay is synchronous.
		queueMicrotask(() => {
			if (tunnel.exited) return;
			tunnel.followLog();
			tunnel.watchPid();
		});
		return tunnel;
	}

	/** The child process, when this tunnel started it; `null` for an adopted one. */
	get process(): ChildProcess | null {
		return this._process;
	}

	/** The cloudflared process id. */
	get pid(): number | undefined {
		return this._pid;
	}

	/** The metrics server address, when one was requested. */
	get metricsAddress(): string | undefined {
		return this.options.metricsAddress;
	}

	/** The log file, when cloudflared writes one. */
	get logFile(): string | undefined {
		return this.options.logFile;
	}

	/** Whether this process runs on without us (detached or adopted). */
	get detached(): boolean {
		return this.options.detached === true;
	}

	/** Connections the log currently shows as up. */
	get liveConnections(): number {
		return this.connections.filter(Boolean).length;
	}

	/**
	 * Stop following the process without stopping it, so another process can
	 * adopt it. Only meaningful for a detached tunnel; no events fire after.
	 */
	release(): void {
		this.follower?.stop();
		this.follower = null;
		if (this.pidWatch) clearInterval(this.pidWatch);
		this.pidWatch = null;
		this.exited = true;
		this._process?.removeAllListeners();
		this.removeAllListeners();
	}

	private stopping: Promise<void> | null = null;

	/**
	 * Stop the tunnel process; resolves once it has exited.
	 *
	 * cloudflared drains its connections on SIGINT before exiting, which takes
	 * seconds. Callers used to get `true` back at once while the process kept
	 * running — a shutdown that "finished" left it holding the tunnel. After
	 * `graceMs` without an exit it is killed outright.
	 */
	stop(graceMs = DEFAULT_STOP_GRACE_MS): Promise<void> {
		const proc = this._process;
		if (!proc) return this.stopPid(graceMs);
		if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
		if (!this.stopping) {
			this.stopping = new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					try {
						proc.kill('SIGKILL');
					} catch {
						// Already gone.
					}
				}, graceMs);
				timer.unref?.();
				proc.once('exit', () => {
					clearTimeout(timer);
					resolve();
				});
			});
			try {
				proc.kill('SIGINT');
			} catch {
				// Already gone; the exit listener resolves.
			}
		}
		return this.stopping;
	}

	/** Stop an adopted process, which is ours only by pid. */
	private stopPid(graceMs: number): Promise<void> {
		const pid = this._pid;
		if (!pid || this.exited || !isPidAlive(pid)) return Promise.resolve();
		if (!this.stopping) {
			this.stopping = new Promise<void>((resolve) => {
				const deadline = Date.now() + graceMs;
				const signal = (name: NodeJS.Signals) => {
					try {
						process.kill(pid, name);
					} catch {
						// Already gone.
					}
				};
				signal('SIGINT');
				const poll = setInterval(() => {
					if (!isPidAlive(pid)) {
						clearInterval(poll);
						this.markExited(0, null);
						resolve();
					} else if (Date.now() > deadline) {
						signal('SIGKILL');
					}
				}, 100);
			});
		}
		return this.stopping;
	}

	/** Register a custom output handler. */
	addHandler(handler: OutputHandler): void {
		this.outputHandlers.push(handler);
	}

	// --- Static factory methods ---

	/** Quick tunnel (TryCloudflare, no account needed). */
	static quick(url?: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel {
		const args = url ? ['tunnel', '--url', url] : ['tunnel', '--hello-world'];
		return new CloudflaredTunnel(args, binaryPath, options);
	}

	/** Token-based tunnel (Cloudflare dashboard-managed). */
	static withToken(token: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel {
		return new CloudflaredTunnel(['tunnel', 'run', '--token', token], binaryPath, options);
	}

	/** Locally-managed tunnel driven by a config file. */
	static withConfig(configPath: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel {
		return new CloudflaredTunnel(['tunnel', '--config', configPath, 'run'], binaryPath, options);
	}

	// --- Static commands ---

	/**
	 * Start `cloudflared tunnel login`. Returns a handle with `.cancel()`.
	 * By default a no-op "browser" is injected so cloudflared prints the auth
	 * URL instead of opening a browser — surface it to the user yourself.
	 */
	static login(callbacks: LoginCallbacks, options?: LoginOptions): LoginHandle {
		const preventBrowserOpen = options?.preventBrowserOpen ?? true;

		let env = process.env;

		if (preventBrowserOpen) {
			const fakeOpenDir = join(tmpdir(), 'cloudflared-noop-open');
			if (!existsSync(fakeOpenDir)) mkdirSync(fakeOpenDir, { recursive: true });
			const fakeScript = '#!/bin/sh\nexit 0\n';
			const cmds = platform() === 'darwin' ? ['open'] : ['xdg-open', 'sensible-browser', 'x-www-browser'];
			for (const cmd of cmds) {
				const p = join(fakeOpenDir, cmd);
				if (!existsSync(p)) {
					writeFileSync(p, fakeScript, { mode: 0o755 });
					chmodSync(p, 0o755);
				}
			}
			env = { ...process.env, BROWSER: 'false', PATH: `${fakeOpenDir}:${process.env.PATH ?? ''}` };
		}

		const proc = spawn(requireBinary(options?.binaryPath), ['tunnel', 'login'], {
			stdio: ['ignore', 'pipe', 'pipe'],
			env
		});

		let urlSent = false;
		let cancelled = false;

		const handleOutput = (data: Buffer) => {
			if (cancelled) return;
			const output = data.toString();
			if (!urlSent) {
				const urlMatch = output.match(/https:\/\/dash\.cloudflare\.com\/argotunnel\S+/);
				if (urlMatch) {
					urlSent = true;
					callbacks.onUrl(urlMatch[0]);
				}
			}
		};

		proc.stdout?.on('data', handleOutput);
		proc.stderr?.on('data', handleOutput);

		proc.on('exit', (code) => {
			if (cancelled) return;
			if (code === 0) callbacks.onComplete();
			else callbacks.onError(`Login failed (exit code ${code})`);
		});

		proc.on('error', (error) => {
			if (cancelled) return;
			callbacks.onError(error.message);
		});

		return {
			process: proc,
			cancel() {
				cancelled = true;
				proc.kill('SIGTERM');
			}
		};
	}

	/** Create a named tunnel. Returns its UUID and credentials file path. */
	static async createTunnel(name: string, options?: CreateTunnelOptions): Promise<CreateTunnelResult> {
		const args = ['tunnel'];
		if (options?.origincert) args.push('--origincert', options.origincert);
		args.push('create');
		if (options?.credentialsFile) args.push('--credentials-file', options.credentialsFile);
		if (options?.secret) args.push('--secret', options.secret);
		args.push(name);

		const { output, exitCode } = await CloudflaredTunnel.run(args, options?.binaryPath);

		if (exitCode !== 0) {
			throw new Error(`Failed to create tunnel (exit code ${exitCode}): ${output.trim()}`);
		}

		const idMatch = output.match(/with id ([a-f0-9-]+)/);
		const credMatch = output.match(/credentials written to (.+\.json)/);

		if (!idMatch || !credMatch) {
			throw new Error(`Could not parse tunnel creation output: ${output}`);
		}

		return { tunnelId: idMatch[1], credentialsFile: credMatch[1].trim(), output };
	}

	/** Delete a tunnel by UUID or name. */
	static async deleteTunnel(tunnel: string, options?: DeleteTunnelOptions): Promise<DeleteTunnelResult> {
		const args = ['tunnel'];
		if (options?.origincert) args.push('--origincert', options.origincert);
		args.push('delete');
		if (options?.force) args.push('--force');
		if (options?.credentialsFile) args.push('--credentials-file', options.credentialsFile);
		args.push(tunnel);

		const { output, exitCode } = await CloudflaredTunnel.run(args, options?.binaryPath);

		if (exitCode !== 0) {
			throw new Error(`Failed to delete tunnel: ${output.trim()}`);
		}

		return { output };
	}

	/** Create a CNAME DNS record pointing `hostname` at a tunnel. */
	static async routeDns(tunnel: string, hostname: string, options?: RouteDnsOptions): Promise<RouteDnsResult> {
		const args = ['tunnel'];
		if (options?.origincert) args.push('--origincert', options.origincert);
		args.push('route', 'dns');
		if (options?.overwriteDns) args.push('--overwrite-dns');
		args.push(tunnel, hostname);

		const { output, exitCode } = await CloudflaredTunnel.run(args, options?.binaryPath);

		if (exitCode === 0) {
			return { alreadyExists: /already exists|updated/i.test(output), output };
		}

		// DNS already points to this tunnel — treat as success.
		if (/already exists|CNAME.*already/i.test(output)) {
			return { alreadyExists: true, output };
		}

		throw new Error(`Failed to route DNS: ${output.trim()}`);
	}

	/** List all tunnels on the authenticated Cloudflare account. */
	static async listTunnels(options?: ListTunnelsOptions): Promise<TunnelListEntry[]> {
		const args = ['tunnel'];
		if (options?.origincert) args.push('--origincert', options.origincert);
		args.push('list', '--output', 'json');

		const { output, exitCode } = await CloudflaredTunnel.run(args, options?.binaryPath);

		if (exitCode !== 0) {
			throw new Error(`Failed to list tunnels: ${output.trim()}`);
		}

		// cloudflared can print warnings (e.g. an update notice) alongside the
		// JSON array, so isolate the array span before parsing.
		const start = output.indexOf('[');
		const end = output.lastIndexOf(']');
		if (start === -1 || end === -1 || end < start) return [];

		try {
			const parsed = JSON.parse(output.slice(start, end + 1));
			if (!Array.isArray(parsed)) return [];
			return parsed.map((entry) => ({
				id: String(entry.id),
				name: String(entry.name),
				connections: Array.isArray(entry.connections) ? entry.connections : []
			}));
		} catch {
			return [];
		}
	}

	// --- Private helpers ---

	/** Run a one-shot cloudflared command and collect all output. */
	private static run(args: string[], binaryPath?: string): Promise<{ output: string; exitCode: number }> {
		return new Promise((resolve, reject) => {
			const proc = spawn(requireBinary(binaryPath), args, {
				stdio: ['ignore', 'pipe', 'pipe']
			});

			let output = '';
			proc.stdout?.on('data', (data: Buffer) => {
				output += data.toString();
			});
			proc.stderr?.on('data', (data: Buffer) => {
				output += data.toString();
			});

			proc.on('exit', (code) => resolve({ output, exitCode: code ?? 1 }));
			proc.on('error', (error) => reject(error));
		});
	}

	// --- Internal ---

	private setupDefaultHandlers(): void {
		// Connections, from either log format.
		this.addHandler((output, tunnel) => {
			const entry = parseJsonLine(output);
			if (entry) {
				this.applyConnection(tunnel, entry.message, entry.fields);
				return;
			}
			const connMatch = output.match(CONN_REGEX);
			const ipMatch = output.match(IP_REGEX);
			const locationMatch = output.match(LOCATION_REGEX);
			const indexMatch = output.match(INDEX_REGEX);
			if (connMatch && ipMatch && locationMatch && indexMatch) {
				const info: ConnectionInfo = { id: connMatch[1], ip: ipMatch[1], location: locationMatch[1] };
				this.connections[Number(indexMatch[1])] = info;
				tunnel.emit('connected', info);
				return;
			}
			if (indexMatch && CONNECTION_LOST_REGEX.test(output)) this.dropConnection(tunnel, Number(indexMatch[1]));
		});

		// TryCloudflare URL.
		this.addHandler((output, tunnel) => {
			const urlMatch = output.match(TRYCLOUDFLARE_REGEX);
			if (urlMatch) {
				tunnel.emit('url', urlMatch[0]);
			}
		});

		// Config update (remote/token tunnels).
		this.addHandler((output, tunnel) => {
			const entry = parseJsonLine(output);
			let configStr: string | undefined;
			let version = 0;
			if (entry) {
				if (typeof entry.fields.config !== 'string') return;
				configStr = entry.fields.config;
				version = Number(entry.fields.version ?? 0);
			} else {
				const configMatch = output.match(CONFIG_REGEX);
				if (!configMatch) return;
				configStr = configMatch[1].replace(/\\"/g, '"');
				version = parseInt(configMatch[2], 10);
			}
			try {
				const config = JSON.parse(configStr);
				tunnel.emit('config', { config, version });
				if (config?.ingress && Array.isArray(config.ingress)) {
					for (const ingress of config.ingress) {
						if (ingress.hostname) {
							tunnel.emit('url', ingress.hostname);
						}
					}
				}
			} catch {
				// Ignore parse errors.
			}
		});
	}

	private applyConnection(tunnel: CloudflaredTunnel, message: string, fields: Record<string, unknown>): void {
		const index = typeof fields.connIndex === 'number' ? fields.connIndex : Number.NaN;
		if (!Number.isInteger(index)) return;
		if (/registered tunnel connection/i.test(message) && !/unregistered/i.test(message) && typeof fields.connection === 'string') {
			const info: ConnectionInfo = {
				id: fields.connection,
				ip: typeof fields.ip === 'string' ? fields.ip : '',
				location: typeof fields.location === 'string' ? fields.location : ''
			};
			this.connections[index] = info;
			tunnel.emit('connected', info);
			return;
		}
		if (fields.level === 'error' || CONNECTION_LOST_REGEX.test(message)) this.dropConnection(tunnel, index);
	}

	private dropConnection(tunnel: CloudflaredTunnel, index: number): void {
		const info = this.connections[index];
		if (!info) return;
		this.connections[index] = undefined;
		tunnel.emit('disconnected', info);
	}

	/** Route a line to the handlers (log-file mode; piped mode routes stdout/stderr). */
	private handleLine(line: string): void {
		for (const handler of this.outputHandlers) {
			try {
				handler(line, this);
			} catch (error) {
				this.emit('error', error instanceof Error ? error : new Error(String(error)));
			}
		}
	}

	private followLog(): void {
		if (!this.options.logFile) return;
		this.follower = new LogFollower(this.options.logFile, (line) => this.handleLine(line));
		this.follower.start();
	}

	private watchPid(): void {
		const pid = this._pid;
		if (!pid) return;
		this.pidWatch = setInterval(() => {
			if (!isPidAlive(pid)) this.markExited(null, null);
		}, PID_POLL_MS);
		this.pidWatch.unref?.();
	}

	private markExited(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exited) return;
		this.exited = true;
		if (this.pidWatch) clearInterval(this.pidWatch);
		this.pidWatch = null;
		this.follower?.stop();
		this.follower = null;
		this.emit('exit', code, signal);
	}

	private createProcess(args: string[], binaryPath?: string): ChildProcess {
		const binPath = requireBinary(binaryPath);
		const detached = this.options.detached === true;
		const child = detached
			// Nothing of ours to write to: a pipe would end it (SIGPIPE) once we are gone.
			? spawn(binPath, args, { stdio: 'ignore', detached: true, windowsHide: true })
			: spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		if (detached) child.unref();

		child.on('error', (error) => this.emit('error', error));
		child.on('exit', (code, signal) => this.markExited(code, signal));

		child.stdout?.on('data', (data: Buffer) => this.emit('stdout', data.toString()));
		child.stderr?.on('data', (data: Buffer) => this.emit('stderr', data.toString()));

		return child;
	}

	private setupEventRouting(): void {
		// With a log file the state comes from the file (JSON); the pipes stay
		// raw `stdout`/`stderr` events only, so nothing is parsed twice.
		const processOutput = (output: string) => {
			if (this.options.logFile) return;
			for (const line of output.split('\n')) if (line.trim()) this.handleLine(line);
		};

		this.on('stdout', processOutput);
		this.on('stderr', processOutput);
	}
}

/** A cloudflared JSON log line, or `null` for anything else. */
function parseJsonLine(line: string): { message: string; fields: Record<string, unknown> } | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) return null;
	try {
		const fields = JSON.parse(trimmed) as Record<string, unknown>;
		return { message: typeof fields.message === 'string' ? fields.message : '', fields };
	} catch {
		return null;
	}
}
