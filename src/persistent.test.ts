/**
 * Health, adoption and quick recovery against a fake `cloudflared` that does
 * what the real one does for these features: JSON log lines to `--logfile`,
 * and a metrics server on `--metrics` answering `/ready` and `/quicktunnel`.
 * Its edge "drops" while the file named by FAKE_EDGE_DOWN exists, and every
 * process gets its own hostname, as real quick tunnels do.
 */

import { describe, it, expect, afterAll } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { platform, tmpdir } from 'os';
import { join } from 'path';
import { isPidAlive } from './cloudflared-tunnel.js';
import { recoveryDelay, MAX_RECOVERY_DELAY_MS } from './modes/quick.js';
import { TunnelKit } from './tunnelkit.js';
import type { ActiveTunnel } from './types.js';

const POSIX = platform() !== 'win32';
const dir = mkdtempSync(join(tmpdir(), 'tunnelkit-persist-'));
const edgeDownFlag = join(dir, 'edge-down');
process.env.FAKE_EDGE_DOWN = edgeDownFlag;
const kits: TunnelKit[] = [];
afterAll(async () => {
	await Promise.all(kits.map((kit) => kit.stopAll()));
	rmSync(dir, { recursive: true, force: true });
});

const installDir = join(dir, 'bin');
mkdirSync(installDir, { recursive: true });
writeFileSync(
	join(installDir, 'cloudflared'),
	`#!/usr/bin/env bun
const fs = require('fs');
const arg = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const logFile = arg('--logfile');
const [host, port] = (arg('--metrics') ?? '127.0.0.1:0').split(':');
const hostname = 'fake-' + process.pid + '.trycloudflare.com';
const write = (entry) => logFile && fs.appendFileSync(logFile, JSON.stringify({ level: 'info', ...entry }) + '\\n');
process.on('SIGINT', () => process.exit(0));
const down = () => fs.existsSync(process.env.FAKE_EDGE_DOWN ?? '/nonexistent');
Bun.serve({ hostname: host, port: Number(port), fetch(request) {
	const path = new URL(request.url).pathname;
	if (path === '/ready') return Response.json({ readyConnections: down() ? 0 : 1 }, { status: down() ? 503 : 200 });
	if (path === '/quicktunnel') return Response.json({ hostname });
	return new Response('', { status: 404 });
} });
write({ message: '|  https://' + hostname + '  |' });
write({ message: 'Registered tunnel connection', connIndex: 0, connection: '11111111-2222-4333-8444-555555555555', ip: '1.2.3.4', location: 'tst' });
setInterval(() => {}, 1000);
`
);
chmodSync(join(installDir, 'cloudflared'), 0o755);

const fast = { intervalMs: 100, retryIntervalMs: 100, timeoutMs: 500 };

function kit(options: ConstructorParameters<typeof TunnelKit>[0] = {}): TunnelKit {
	const tk = new TunnelKit({ dataDir: join(dir, 'data'), installDir, store: false, quickTimeoutMs: 5000, ...options });
	kits.push(tk);
	return tk;
}

/** Resolves with the tunnel once `predicate` holds for it, or rejects after `ms`. */
function until(tk: TunnelKit, id: string, predicate: (t: ActiveTunnel) => boolean, ms = 4000): Promise<ActiveTunnel> {
	return new Promise((resolve, reject) => {
		const check = () => {
			const tunnel = tk.list().find((t) => t.id === id);
			if (tunnel && predicate(tunnel)) {
				clearInterval(timer);
				clearTimeout(deadline);
				resolve(tunnel);
			}
		};
		const timer = setInterval(check, 25);
		const deadline = setTimeout(() => {
			clearInterval(timer);
			reject(new Error(`timed out waiting on ${id}: ${JSON.stringify(tk.list().find((t) => t.id === id)?.health)}`));
		}, ms);
		check();
	});
}

const pidOf = (url: string) => Number(url.match(/fake-(\d+)\./)?.[1]);

describe.skipIf(!POSIX)('persistent tunnels', () => {
	it('outlive a detach and are adopted, URL and health intact, by the next manager', async () => {
		const first = kit({ persistent: true, health: { ...fast, probe: false } });
		const { id, publicUrl } = await first.quick.start({ service: 5101 });
		await until(first, id, (t) => t.health?.state === 'online');

		first.detachAll();
		expect(first.list()).toHaveLength(0);
		expect(isPidAlive(pidOf(publicUrl))).toBe(true);

		const second = kit({ persistent: true, health: { ...fast, probe: false } });
		const adopted = await second.adoptAll();
		expect(adopted.map((t) => [t.id, t.publicUrl])).toEqual([[id, publicUrl]]);
		const tunnel = await until(second, id, (t) => t.health?.state === 'online' && t.connections.length === 1);
		expect(tunnel.connections[0].location).toBe('tst');

		await second.stopAll();
		expect(isPidAlive(pidOf(publicUrl))).toBe(false);
		expect(await kit({ persistent: true }).adoptAll()).toEqual([]);
	});

	it('reports a lost edge as reconnecting and comes back online with it', async () => {
		const tk = kit({ persistent: true, health: { ...fast, probe: false } });
		const { id } = await tk.quick.start({ service: 5102 });
		await until(tk, id, (t) => t.health?.state === 'online');
		writeFileSync(edgeDownFlag, '');
		await until(tk, id, (t) => t.health?.state === 'reconnecting');
		rmSync(edgeDownFlag);
		await until(tk, id, (t) => t.health?.state === 'online');
		await tk.stopAll();
	});

	it('replaces a quick tunnel whose URL stays unreachable, under the same id', async () => {
		const tk = kit({
			persistent: true,
			health: { ...fast, probe: { verify: () => false }, quickRecoverAfterMs: 1 }
		});
		const recovered = new Promise<{ id: string; previousUrl: string; publicUrl: string }>((resolve) => tk.once('recovered', resolve));
		const { id, publicUrl } = await tk.quick.start({ service: 5103 });
		const event = await recovered;
		expect(event.id).toBe(id);
		expect(event.previousUrl).toBe(publicUrl);
		expect(event.publicUrl).not.toBe(publicUrl);
		expect(tk.list().filter((t) => t.id === id).map((t) => t.publicUrl)).toEqual([event.publicUrl]);

		await tk.stopAll();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(isPidAlive(pidOf(publicUrl))).toBe(false);
		expect(isPidAlive(pidOf(event.publicUrl))).toBe(false);
	});

	it('backs off when new URLs do not help, instead of replacing the tunnel every check', async () => {
		const tk = kit({
			persistent: true,
			health: { ...fast, probe: { verify: () => false }, quickRecoverAfterMs: 300 }
		});
		let recoveries = 0;
		tk.on('recovered', () => recoveries++);
		await tk.quick.start({ service: 5105 });
		// Unreachable after two checks (~200 ms), then waits of 300, 600, 1200 ms…
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(recoveries).toBeGreaterThanOrEqual(1);
		expect(recoveries).toBeLessThanOrEqual(3);
		await tk.stopAll();
	});

	it('drops records it cannot trust without signalling their pid', async () => {
		const tk = kit({ persistent: true });
		const runDir = join(dir, 'data', 'run');
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, 'tunnels.json'), JSON.stringify([
			// Alive, but not a cloudflared of ours: this very test process.
			{ id: 'quick:http://localhost:1', type: 'quick', pid: process.pid, logFile: join(runDir, 'x.log'), metricsAddress: '127.0.0.1:1', startedAt: new Date().toISOString(), service: 'http://localhost:1' },
			// Gone.
			{ id: 'quick:http://localhost:2', type: 'quick', pid: 2 ** 22 + 7, logFile: join(runDir, 'y.log'), metricsAddress: '127.0.0.1:1', startedAt: new Date().toISOString(), service: 'http://localhost:2' }
		]));
		expect(await tk.adoptAll()).toEqual([]);
		expect(await kit({ persistent: true }).adoptAll()).toEqual([]);
	});
});

describe('recoveryDelay', () => {
	it('doubles per failed recovery and stops at the cap', () => {
		expect(recoveryDelay(60_000, 0)).toBe(60_000);
		expect(recoveryDelay(60_000, 1)).toBe(120_000);
		expect(recoveryDelay(60_000, 3)).toBe(480_000);
		expect(recoveryDelay(60_000, 20)).toBe(MAX_RECOVERY_DELAY_MS);
		expect(recoveryDelay(MAX_RECOVERY_DELAY_MS * 2, 5)).toBe(MAX_RECOVERY_DELAY_MS * 2);
	});
});

describe.skipIf(!POSIX)('non-persistent tunnels', () => {
	it('are health-checked and leave nothing behind for adoption', async () => {
		const tk = kit({ health: { ...fast, probe: false } });
		const { id } = await tk.quick.start({ service: 5104 });
		await until(tk, id, (t) => t.health?.state === 'online');
		await tk.stopAll();
		expect(await kit({ persistent: true }).adoptAll()).toEqual([]);
	});
});
