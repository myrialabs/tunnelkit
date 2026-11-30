import { describe, it, expect, afterAll } from 'bun:test';
import {
	classifyResponse,
	initialHealth,
	nextHealth,
	probePublicUrl,
	readEdgeConnections,
	readQuickHostname,
	resolveHealthOptions,
	resolvePublicly,
	FAILURES_BEFORE_DEGRADED,
	STARTING_GRACE_MS,
	type TunnelHealth
} from './health.js';

const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => {
	for (const server of servers) server.stop(true);
});

function serve(fetch: (request: Request) => Response | Promise<Response>): string {
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch });
	servers.push(server);
	return `127.0.0.1:${server.port}`;
}

describe('classifyResponse', () => {
	it('reads 530 as a tunnel Cloudflare cannot reach', () => {
		expect(classifyResponse(530, 'cloudflare').kind).toBe('tunnel-down');
	});

	it('reads a Cloudflare 502/503/504 as the service behind the tunnel being down', () => {
		for (const status of [502, 503, 504]) expect(classifyResponse(status, 'cloudflare').kind).toBe('origin-down');
	});

	it('takes anything else as the service answering — including its own errors', () => {
		expect(classifyResponse(200, 'cloudflare').kind).toBe('ok');
		expect(classifyResponse(404, 'cloudflare').kind).toBe('ok');
		expect(classifyResponse(500, 'cloudflare').kind).toBe('ok');
		expect(classifyResponse(502, 'nginx').kind).toBe('ok');
	});
});

describe('nextHealth', () => {
	const online: TunnelHealth = { state: 'online', since: '2026-01-01T00:00:00.000Z', edgeConnections: 4 };
	const at = new Date('2026-01-01T00:01:00.000Z');

	it('reports a lost edge at once', () => {
		const { health } = nextHealth(online, { edge: 0, loggedConnections: 4, probe: null }, 0, at);
		expect(health.state).toBe('reconnecting');
		expect(health.since).toBe(at.toISOString());
	});

	it('keeps a new tunnel starting while its first connection is on the way, but not forever', () => {
		const start = initialHealth(at);
		const soon = new Date(at.getTime() + 5_000);
		expect(nextHealth(start, { edge: 0, loggedConnections: 0, probe: null }, 0, soon).health.state).toBe('starting');
		const late = new Date(at.getTime() + STARTING_GRACE_MS + 1);
		expect(nextHealth(start, { edge: 0, loggedConnections: 0, probe: null }, 0, late).health.state).toBe('reconnecting');
	});

	it('falls back to the logged connections when the metrics server is silent', () => {
		expect(nextHealth(online, { edge: null, loggedConnections: 0, probe: null }, 0, at).health.state).toBe('reconnecting');
		expect(nextHealth(online, { edge: null, loggedConnections: 2, probe: null }, 0, at).health.state).toBe('online');
	});

	it('needs consecutive public failures before an online tunnel is degraded', () => {
		const failing = { edge: 4, loggedConnections: 4, probe: { kind: 'unreachable' as const, detail: 'gone' } };
		let state = { health: online, failures: 0 };
		for (let i = 1; i < FAILURES_BEFORE_DEGRADED; i++) {
			state = nextHealth(state.health, failing, state.failures, at);
			expect(state.health.state).toBe('online');
		}
		state = nextHealth(state.health, failing, state.failures, at);
		expect(state.health.state).toBe('unreachable');
		expect(state.health.detail).toBe('gone');
	});

	it('reports a failure at once when the tunnel was not online', () => {
		const { health } = nextHealth(initialHealth(at), { edge: 1, loggedConnections: 1, probe: { kind: 'origin-down', detail: 'x' } }, 0, at);
		expect(health.state).toBe('origin-down');
	});

	it('maps a 530 behind a connected edge to reconnecting', () => {
		const { health } = nextHealth(initialHealth(at), { edge: 1, loggedConnections: 1, probe: { kind: 'tunnel-down', detail: 'x' } }, 0, at);
		expect(health.state).toBe('reconnecting');
	});

	it('keeps `since` while the state holds, and resets the failure count on success', () => {
		const first = nextHealth(initialHealth(at), { edge: 1, loggedConnections: 1, probe: { kind: 'ok' } }, 3, at);
		expect(first.failures).toBe(0);
		const later = new Date(at.getTime() + 60_000);
		const second = nextHealth(first.health, { edge: 1, loggedConnections: 1, probe: { kind: 'ok' } }, 0, later);
		expect(second.health.since).toBe(first.health.since);
		expect(second.health.checkedAt).toBe(later.toISOString());
	});
});

describe('resolveHealthOptions', () => {
	it('is off with false and fills defaults otherwise', () => {
		expect(resolveHealthOptions(false)).toBeNull();
		expect(resolveHealthOptions(undefined)).toEqual({ intervalMs: 30_000, retryIntervalMs: 10_000, timeoutMs: 10_000, probe: {}, quickRecoverAfterMs: 0 });
		expect(resolveHealthOptions({ probe: false })?.probe).toBe(false);
	});
});

describe('metrics server reads', () => {
	it('reads ready connections and the quick hostname', async () => {
		const address = serve((request) => {
			const path = new URL(request.url).pathname;
			if (path === '/ready') return Response.json({ status: 503, readyConnections: 0 }, { status: 503 });
			return Response.json({ hostname: 'abc.trycloudflare.com' });
		});
		expect(await readEdgeConnections(address, 1000)).toBe(0);
		expect(await readQuickHostname(address, 1000)).toBe('abc.trycloudflare.com');
	});

	it('returns null when nothing answers', async () => {
		expect(await readEdgeConnections('127.0.0.1:1', 500)).toBeNull();
		expect(await readQuickHostname('127.0.0.1:1', 500)).toBeNull();
	});
});

describe('probePublicUrl', () => {
	const context = { id: 'quick:test', publicUrl: '' };

	it('classifies the answer and runs verify only on a real one', async () => {
		let verified = 0;
		const base = `http://${serve((request) => {
			const path = new URL(request.url).pathname;
			if (path === '/down') return new Response('Bad gateway', { status: 502, headers: { server: 'cloudflare' } });
			return new Response('nonce-1');
		})}`;
		const verify = async (response: Response) => {
			verified++;
			return (await response.text()) === 'nonce-1';
		};
		expect((await probePublicUrl(base, { path: '/down', verify }, context, 1000)).kind).toBe('origin-down');
		expect(verified).toBe(0);
		expect((await probePublicUrl(base, { path: '/probe', verify }, context, 1000)).kind).toBe('ok');
		expect(verified).toBe(1);
	});

	it('reports a service that answers with someone else as unreachable', async () => {
		const base = `http://${serve(() => new Response('another app'))}`;
		const outcome = await probePublicUrl(base, { verify: async (r) => (await r.text()) === 'mine' }, context, 1000);
		expect(outcome.kind).toBe('unreachable');
	});

	it('reports a host that cannot be reached as unreachable', async () => {
		expect((await probePublicUrl('http://127.0.0.1:1', {}, context, 1000)).kind).toBe('unreachable');
	});
});

describe('resolvePublicly', () => {
	const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

	it('returns the addresses public DNS has', async () => {
		const result = await resolvePublicly('a.trycloudflare.com', 1000, answer({ Status: 0, Answer: [{ type: 5, data: 'x.' }, { type: 1, data: '104.16.230.132' }] }) as typeof fetch);
		expect(result).toEqual({ addresses: ['104.16.230.132'] });
	});

	it('reports a name that does not exist', async () => {
		expect(await resolvePublicly('gone.trycloudflare.com', 1000, answer({ Status: 3 }) as typeof fetch)).toBe('missing');
	});

	it('asks the next resolver when one fails, and gives up with null', async () => {
		let calls = 0;
		const flaky = (async () => {
			calls++;
			if (calls === 1) throw new Error('offline');
			return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '1.2.3.4' }] }));
		}) as unknown as typeof fetch;
		expect(await resolvePublicly('a.example.com', 1000, flaky)).toEqual({ addresses: ['1.2.3.4'] });
		const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
		expect(await resolvePublicly('a.example.com', 1000, down)).toBeNull();
	});
});
