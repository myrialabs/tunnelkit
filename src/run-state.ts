/**
 * Running tunnels, on disk — what a later process needs to adopt them.
 *
 * A persistent {@link TunnelKit} runs cloudflared detached, so a tunnel can
 * outlive the process that started it (a server restarting to apply an update,
 * or one that crashed). Each such tunnel is recorded here with its pid, log
 * file and metrics address; `adoptAll()` in the next process reads the records
 * back. A record is removed when its tunnel stops, so what is left after a
 * clean shutdown is nothing.
 *
 * Lives in `<dataDir>/run/` next to the log files, and is written atomically
 * (temp file + rename) so a crash mid-write never leaves half a file.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { IngressInfo, TunnelType } from './types.js';

export interface RunRecord {
	id: string;
	type: TunnelType;
	pid: number;
	logFile: string;
	metricsAddress: string;
	startedAt: string;
	/** Quick: the resolved service. */
	service?: string;
	/** Quick: minutes until auto-stop, counted from `startedAt`. */
	autoStopMinutes?: number;
	/** Remote/local: display name. */
	name?: string;
	/** Local: the ingress it was started with (remote ingress is replayed from the log). */
	ingress?: IngressInfo[];
}

export class RunState {
	readonly dir: string;
	private readonly file: string;

	constructor(dataDir: string, private readonly enabled: boolean) {
		this.dir = join(dataDir, 'run');
		this.file = join(this.dir, 'tunnels.json');
	}

	/** Log file for a tunnel id — the id made safe for a file name. */
	logFileFor(id: string): string {
		return join(this.dir, `${id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.log`);
	}

	list(): RunRecord[] {
		if (!existsSync(this.file)) return [];
		try {
			const parsed = JSON.parse(readFileSync(this.file, 'utf-8')) as unknown;
			return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
		} catch {
			return [];
		}
	}

	save(record: RunRecord): void {
		if (!this.enabled) return;
		this.write([...this.list().filter((r) => r.id !== record.id), record]);
	}

	remove(id: string): void {
		if (!this.enabled && !existsSync(this.file)) return;
		const records = this.list();
		if (!records.some((r) => r.id === id)) return;
		this.write(records.filter((r) => r.id !== id));
	}

	/** Remove a record and its log file (its process is gone). */
	discard(record: RunRecord): void {
		this.remove(record.id);
		rmSync(record.logFile, { force: true });
	}

	/** Delete log files no record and no running tunnel uses (left by a crash). */
	pruneLogs(inUse: Iterable<string>): void {
		if (!existsSync(this.dir)) return;
		const keep = new Set([...this.list().map((r) => r.logFile), ...inUse]);
		for (const name of readdirSync(this.dir)) {
			const path = join(this.dir, name);
			if (name.endsWith('.log') && !keep.has(path)) rmSync(path, { force: true });
		}
	}

	private write(records: RunRecord[]): void {
		mkdirSync(this.dir, { recursive: true });
		if (records.length === 0) {
			rmSync(this.file, { force: true });
			return;
		}
		const temp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(records, null, 2), { mode: 0o600 });
		renameSync(temp, this.file);
	}
}

function isRecord(value: unknown): value is RunRecord {
	if (!value || typeof value !== 'object') return false;
	const r = value as Partial<RunRecord>;
	return typeof r.id === 'string'
		&& (r.type === 'quick' || r.type === 'remote' || r.type === 'local')
		&& typeof r.pid === 'number'
		&& typeof r.logFile === 'string'
		&& typeof r.metricsAddress === 'string'
		&& typeof r.startedAt === 'string';
}
