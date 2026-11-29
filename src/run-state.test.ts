import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RunState, type RunRecord } from './run-state.js';

const dir = mkdtempSync(join(tmpdir(), 'tunnelkit-run-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const record = (id: string): RunRecord => ({
	id,
	type: 'quick',
	pid: 123,
	logFile: join(dir, 'run', `${id}.log`),
	metricsAddress: '127.0.0.1:20241',
	startedAt: new Date(0).toISOString(),
	service: 'http://localhost:3000'
});

describe('RunState', () => {
	it('saves, replaces and removes records, and leaves no file once empty', () => {
		const state = new RunState(join(dir, 'a'), true);
		state.save(record('one'));
		state.save(record('two'));
		state.save({ ...record('one'), pid: 456 });
		expect(state.list().map((r) => [r.id, r.pid])).toEqual([['two', 123], ['one', 456]]);
		state.remove('two');
		state.remove('one');
		expect(state.list()).toEqual([]);
		expect(existsSync(join(dir, 'a', 'run', 'tunnels.json'))).toBe(false);
	});

	it('writes nothing when disabled', () => {
		const state = new RunState(join(dir, 'b'), false);
		state.save(record('one'));
		expect(state.list()).toEqual([]);
	});

	it('ignores a broken file and malformed entries', () => {
		const state = new RunState(join(dir, 'c'), true);
		state.save(record('one'));
		writeFileSync(join(dir, 'c', 'run', 'tunnels.json'), '[{"id":"x"}, 5]');
		expect(state.list()).toEqual([]);
		writeFileSync(join(dir, 'c', 'run', 'tunnels.json'), 'not json');
		expect(state.list()).toEqual([]);
	});

	it('prunes log files nothing uses any more', () => {
		const state = new RunState(join(dir, 'd'), true);
		state.save({ ...record('kept'), logFile: join(dir, 'd', 'run', 'kept.log') });
		for (const name of ['kept.log', 'running.log', 'stale.log']) writeFileSync(join(dir, 'd', 'run', name), '');
		state.pruneLogs([join(dir, 'd', 'run', 'running.log')]);
		expect(['kept.log', 'running.log', 'stale.log'].map((n) => existsSync(join(dir, 'd', 'run', n)))).toEqual([true, true, false]);
		expect(existsSync(join(dir, 'd', 'run', 'tunnels.json'))).toBe(true);
	});

	it('makes ids safe for file names', () => {
		const state = new RunState(dir, true);
		expect(state.logFileFor('quick:http://localhost:3000')).toBe(join(dir, 'run', 'quick_http_localhost_3000.log'));
	});
});
