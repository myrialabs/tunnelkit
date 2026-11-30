# tunnelkit API reference

This page documents the programmatic API. For the terminal command, see the
[CLI reference](../operations/cli.md).

All exports come from the package root: `import { … } from '@myrialabs/tunnelkit'`.

- [`TunnelKit`](#tunnelkit)
- [`TunnelStore`](#tunnelstore)
- [`CloudflaredTunnel`](#cloudflaredtunnel)
- [Binary functions](#binary-functions)
- [Utilities & types](#utilities--types)

---

## TunnelKit

High-level orchestration over all three tunnel modes. A typed `EventEmitter`.

```ts
new TunnelKit(options?: TunnelKitOptions)
```

Each mode is reached through its own namespace:

- `tk.quick` — quick (TryCloudflare) tunnels.
- `tk.remote` — remote (token-based) tunnels.
- `tk.local` — local (named) tunnels **and** all Cloudflare-account operations (`login`, `list`,
  `delete`, …), since only named tunnels touch your account.

Cross-cutting concerns — the binary, `list()`/`stopAll()`, the store, and events — stay on `tk`
itself.

### TunnelKitOptions

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `dataDir` | `string` | `~/.tunnelkit` | All persisted state: `cert.pem`, credentials, generated configs, and the saved-tunnels store. |
| `installDir` | `string` | `~/.tunnelkit/bin` | The managed cloudflared binary only — separate so a shared binary can live outside your data. |
| `logger` | `Logger` | silent | `{ log?, warn?, error? }`; pass `console` for output. |
| `quickTimeoutMs` | `number` | `30000` | Timeout waiting for a quick-tunnel URL. |
| `connectTimeoutMs` | `number` | `60000` | Timeout waiting for remote/local connection. |
| `isTunnelKnown` | `(tunnelId: string) => boolean` | store-aware (checks `getLocals()`) | Guards named tunnels you track from orphan cleanup during `create`. |
| `store` | `boolean \| TunnelStore` | `true` | Persist started tunnels. `true`/omit = auto-save under `dataDir`; `false` = noop (reads empty, writes skipped); a `TunnelStore` = bring your own instance. |
| `persistent` | `boolean` | `false` | Run tunnels detached and record them under `<dataDir>/run/`, so they outlive this process and the next one can [`adoptAll()`](#status--lifecycle) them. |
| `health` | `false \| HealthOptions` | enabled | Health checks for running tunnels — see [Health](#health). `false` turns them off. |

### Binary — `tk.bin`

| Method | Returns | Description |
| --- | --- | --- |
| `tk.bin.ensure()` | `Promise<string>` | Resolve a usable `cloudflared`, downloading on first use. Returns its path. |
| `tk.bin.isInstalled()` | `boolean` | Whether a managed binary exists in `installDir`. |
| `tk.bin.status()` | `BinaryStatus` | `{ installed, version, path }`. |
| `tk.bin.install(version?)` | `Promise<string>` | Download cloudflared into `installDir`; returns its path. |

### Quick tunnel — `tk.quick`

```ts
tk.quick.start(opts: { service: string | number; autoStopMinutes?: number; signal?: AbortSignal }, onProgress?: ProgressCallback)
  : Promise<{ id: string; service: string; publicUrl: string; timings: Record<string, number> }>
tk.quick.stop(service: string | number): Promise<void>
tk.quick.isActive(service: string | number): boolean
```

`service` accepts a bare port (`3000` → `http://localhost:3000`) or a full URL. `tk.quick.stop`
accepts the same port/URL you started with, or the returned `id` (`quick:<service>`). `signal`
aborts an in-progress start — see [Advanced usage](../guides/advanced-usage.md#aborting-a-start-with-abortsignal).

### Remote tunnel — `tk.remote`

```ts
tk.remote.start(opts: { id: string; token: string; name?: string; signal?: AbortSignal }, onProgress?: ProgressCallback)
  : Promise<{ ingress: IngressInfo[]; timings: Record<string, number> }>
tk.remote.stop(id: string): Promise<void>
tk.remote.ingress(id: string): IngressInfo[]
tk.remote.isActive(id: string): boolean
```

### Local tunnel — `tk.local`

```ts
// Authentication
tk.local.checkAuth(): { authenticated: boolean; certPath: string }
tk.local.certPath(): string
tk.local.login(callbacks: LoginCallbacks): void          // { onUrl, onComplete, onError }
tk.local.cancelLogin(): void
tk.local.logout(): { success: boolean }

// Named tunnel management (Cloudflare account)
tk.local.prepare(opts: { id: string; hostname: string; service: string })
  : Promise<LocalTunnelConfig>             // find saved config, or create + routeDns + save
tk.local.create(name: string): Promise<{ tunnelId: string; credentialsFile: string }>
tk.local.delete(tunnelId: string, credentialsFile?: string): Promise<void>
tk.local.cleanupFiles(tunnelId: string): void
tk.local.routeDns(tunnelName: string, hostname: string): Promise<{ alreadyExists: boolean }>
tk.local.writeConfig(config: { tunnelId; credentialsFile; ingress }): string  // returns config.yml path
tk.local.list(): Promise<TunnelListEntry[]>

// Running
tk.local.start(config: LocalTunnelConfig, onProgress?: ProgressCallback, opts?: { signal?: AbortSignal })
  : Promise<{ ingress: IngressInfo[]; timings: Record<string, number> }>
tk.local.stop(id: string): Promise<void>
tk.local.isActive(id: string): boolean
```

`LocalTunnelConfig`: `{ id, name, tunnelId, credentialsFile, ingress: IngressInfo[] }`, where:

- `id` — your handle in TunnelKit's registry (passed to `stop`/`isActive`).
- `name` — the Cloudflare tunnel name (from `create`).
- `tunnelId` / `credentialsFile` — returned by `create`.

`id` and `name` are independent. `start` throws if `ingress` is empty.

### Persistence

```ts
tk.store               // TunnelStore
```

Remote and local tunnels are auto-saved on start (quick tunnels are not). Read them back with `tk.restoreAll()`. See [`TunnelStore`](#tunnelstore).

### Status & lifecycle

```ts
tk.list(): ActiveTunnel[]                              // every running tunnel, all modes
tk.stop(id: string): Promise<void>                     // stop a single tunnel by id; resolves once cloudflared exited
tk.stopAll(): Promise<void>                            // stop every managed tunnel; resolves once all exited
tk.restoreAll(): Promise<{ remotes: number; locals: number }>  // start all saved tunnels
tk.detachAll(): void                                   // let go of every tunnel without stopping it (persistent mode)
tk.adoptAll(): Promise<ActiveTunnel[]>                 // take over tunnels a previous process left running
```

With `persistent: true`, a planned restart is `tk.detachAll()` before exiting and `tk.adoptAll()`
on the next start: the tunnels keep running in between, so a quick tunnel keeps its URL. A process
that crashed leaves its tunnels running too, and `adoptAll()` picks them up the same way. A record
whose cloudflared has exited is dropped; so is one whose pid is alive but whose metrics server does
not answer — that pid may belong to another program now, so it is never signalled.

To list named tunnels on your Cloudflare account (not just the running ones), use
[`tk.local.list()`](#local-tunnel--tklocal).

### Events

| Event | Payload | When |
| --- | --- | --- |
| `status-changed` | `(tunnels: ActiveTunnel[])` | A tunnel starts or stops, or its `connections` changes |
| `ingress-update` | `({ id: string; ingress: IngressInfo[] })` | A remote tunnel's ingress syncs from Cloudflare |
| `connection` | `({ id: string; info: ConnectionInfo; status: 'up' \| 'down' })` | An edge connection comes up or goes down |
| `health` | `({ id: string; health: TunnelHealth; previous: TunnelHealth })` | After every health check |
| `recovered` | `({ id: string; previousUrl: string; publicUrl: string })` | An unreachable quick tunnel was replaced — it has a new URL |

Each `ActiveTunnel` carries its `health` and live `connections`; `status-changed` fires whenever
either changes state. Use the `connection` event for per-edge detail (ip / location) as it happens.

### Health

cloudflared's output cannot tell you whether a tunnel works. Through a network outage it logs
"retrying" without ever reporting the connection it lost; Cloudflare can withdraw a quick tunnel's
hostname while cloudflared stays connected; and the service behind a tunnel can stop while the
tunnel is fine. So every tunnel is checked from two independent places:

- **The edge** — cloudflared's metrics server (`/ready`) reports how many connections it holds to
  Cloudflare.
- **The public URL** — a request through Cloudflare to the tunnel's own hostname: `530` means
  the tunnel is not connected, a Cloudflare `502`/`503`/`504` means the local service is down, a
  DNS or network failure means the hostname is gone, anything else is the service answering.

| `TunnelHealthState` | Meaning |
| --- | --- |
| `starting` | Started, first connection still on its way (up to 60 s). |
| `online` | Connected and answering on its public URL. |
| `reconnecting` | No connection to Cloudflare; cloudflared is retrying (usually the network). |
| `origin-down` | Connected, but the local service behind it does not answer. |
| `unreachable` | Connected, but the public URL does not reach this tunnel. |

A failing public URL is only believed on the second check in a row, so a single dropped request
does not flip a healthy tunnel; a lost edge is reported at once.

```ts
interface HealthOptions {
  intervalMs?: number;          // between checks while online (default 30000)
  retryIntervalMs?: number;     // between checks otherwise (default 10000)
  timeoutMs?: number;           // per request (default 10000)
  probe?: false | {             // false = edge only
    path?: string;              // requested on the public URL (default '/')
    verify?: (response: Response, ctx: { id: string; publicUrl: string }) => boolean | Promise<boolean>;
    publicDns?: boolean;        // retry via public DNS when this machine can't resolve it (default true)
  };
  quickRecoverAfterMs?: number; // replace a quick tunnel unreachable this long (default 0 = never)
}

interface TunnelHealth {
  state: TunnelHealthState;
  since: string;                 // ISO — when this state began
  checkedAt?: string;            // ISO — last check
  edgeConnections: number | null;  // from the metrics server; null when it did not answer
  detail?: string;               // why, when not online
}
```

`verify` confirms the answer came from your own service — serve a per-process secret at `path`
and compare it. Without it, any non-error answer counts.

When this machine cannot reach the public URL, the probe asks public DNS (DNS-over-HTTPS:
Cloudflare, then Google) where the hostname lives and requests it there, with TLS still checked
against the hostname. A local resolver that cached "no such name" — easy for a quick tunnel probed
the moment it starts — then no longer makes a working tunnel look `unreachable` (and get replaced).
A hostname public DNS does not know is `unreachable` for certain. `publicDns: false` turns this off.

With `quickRecoverAfterMs`, an `unreachable` quick tunnel is replaced by a new cloudflared for the
same service under the same id, and `recovered` reports the new URL. The old one keeps running
until the new one is up. Recoveries that do not help back off — each waits twice as long as the
last, up to 30 minutes — so a service that answers wrongly does not get a new URL every check.

The pure pieces are exported for your own checks: `classifyResponse`, `nextHealth`,
`probePublicUrl`, `readEdgeConnections`, `readQuickHostname`, `resolvePublicly`.

---

## TunnelStore

JSON-file persistence (`<dataDir>/config.json`, written `0600`). `TunnelKit` auto-saves to this by
default; it has no dependency on `TunnelKit`, so you can also use it standalone.

```ts
new TunnelStore(options?: { dataDir?: string; logger?: Logger })
store.path                         // absolute path to config.json
```

| Method | Returns | Description |
| --- | --- | --- |
| `getRemotes()` | `RemoteTunnelConfig[]` | All remote configs. |
| `getRemote(id)` | `RemoteTunnelConfig \| null` | One remote config. |
| `addRemote(name, token)` | `RemoteTunnelConfig` | Persist a new remote config (generates `id`). |
| `upsertRemote(id, name, token)` | `RemoteTunnelConfig` | Insert or update by `id` (used by auto-save). |
| `removeRemote(id)` | `boolean` | Remove; `true` if it existed. |
| `getLocals()` | `LocalTunnelConfig[]` | All local tunnels. |
| `getLocal(id)` | `LocalTunnelConfig \| null` | One local tunnel. |
| `addLocal(name, tunnelId, credentialsFile)` | `LocalTunnelConfig` | Persist a new local tunnel (empty ingress). |
| `upsertLocal(entry)` | `LocalTunnelConfig` | Insert or replace by `entry.id` (used by auto-save). |
| `removeLocal(id)` | `boolean` | Remove; `true` if it existed. |
| `addLocalIngress(id, hostname, service)` | `LocalTunnelConfig \| null` | Add or update an ingress rule (matched by hostname). |
| `removeLocalIngress(id, hostname)` | `LocalTunnelConfig \| null` | Remove an ingress rule. |
| `getZone()` / `setZone(zone)` / `clearZone()` | `string \| null` / `void` / `void` | Authorized DNS zone. |

`RemoteTunnelConfig`: `{ id, name, token }`. `LocalTunnelConfig`: `{ id, name, tunnelId, credentialsFile, ingress: IngressInfo[] }`.

---

## CloudflaredTunnel

Low-level typed `EventEmitter` around a `cloudflared` process. Most callers should prefer `TunnelKit`.

### Factories

```ts
CloudflaredTunnel.quick(url?: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel
CloudflaredTunnel.withToken(token: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel
CloudflaredTunnel.withConfig(configPath: string, binaryPath?: string, options?: CloudflaredRunOptions): CloudflaredTunnel
CloudflaredTunnel.adopt(handle: { pid: number; logFile: string; metricsAddress?: string }): CloudflaredTunnel
```

`CloudflaredRunOptions`:

| Option | Description |
| --- | --- |
| `logFile` | cloudflared also writes JSON log lines here, and the tunnel reads its state from the file instead of the pipes. Truncated at start. |
| `metricsAddress` | `host:port` for cloudflared's metrics server (`--metrics`). |
| `detached` | Own process group, no pipes: it outlives this process. Requires `logFile`. |

`adopt()` reattaches to a cloudflared started earlier with a log file and replays the log, so URL,
ingress and connections come back; `exit` fires when the pid goes away. Attach listeners in the
same tick — the replay starts right after.

### Instance

```ts
tunnel.process            // the ChildProcess it started; null for an adopted one
tunnel.pid                // the cloudflared pid
tunnel.metricsAddress     // when requested
tunnel.logFile            // when cloudflared writes one
tunnel.liveConnections    // connections the log shows as up
tunnel.stop(graceMs?): Promise<void>  // SIGINT; resolves once the process exited, SIGKILL after graceMs (default 5000)
tunnel.release(): void    // stop following it without stopping it (detached), so another process can adopt it
tunnel.addHandler(fn)     // register a custom output parser
```

### Static commands

```ts
CloudflaredTunnel.login(callbacks: LoginCallbacks, options?: LoginOptions): LoginHandle
CloudflaredTunnel.createTunnel(name, options?: CreateTunnelOptions): Promise<CreateTunnelResult>
CloudflaredTunnel.deleteTunnel(tunnel, options?: DeleteTunnelOptions): Promise<DeleteTunnelResult>
CloudflaredTunnel.routeDns(tunnel, hostname, options?: RouteDnsOptions): Promise<RouteDnsResult>
CloudflaredTunnel.listTunnels(options?: ListTunnelsOptions): Promise<TunnelListEntry[]>
```

All command options accept `origincert` and `binaryPath`. `LoginOptions` also accepts
`preventBrowserOpen` (default `true`). `DeleteTunnelOptions` accepts `force`. `RouteDnsOptions`
accepts `overwriteDns`.

### Events (`CloudflaredTunnelEvents`)

| Event | Payload |
| --- | --- |
| `url` | `(url: string)` — TryCloudflare URL or ingress hostname |
| `connected` | `(info: ConnectionInfo)` |
| `disconnected` | `(info: ConnectionInfo)` |
| `config` | `({ config, version })` — config update pushed from Cloudflare (remote tunnels) |
| `error` | `(error: Error)` |
| `exit` | `(code, signal)` |
| `stdout` / `stderr` | `(data: string)` — raw pipe output (not emitted for a detached or adopted tunnel) |

### CloudflaredMissingError

Thrown when no `cloudflared` binary can be resolved.

---

## Binary functions

```ts
defaultInstallDir(): string                             // ~/.tunnelkit/bin
getBinaryPath(installDir?): string                      // path to managed binary
isBinaryInstalled(installDir?): boolean
resolveCloudflaredBinary(installDir?): string | null    // managed, else PATH, else null
getBinaryVersion(binaryPath): string | null
getBinaryStatus(installDir?): BinaryStatus              // { installed, version, path }
installBinary(options?: InstallBinaryOptions): Promise<string>
```

`InstallBinaryOptions`: `{ installDir?, version?, logger? }`. `BinaryStatus`: `{ installed, version, path }`.

---

## Utilities & types

```ts
which(binary: string): string | null   // cross-runtime PATH lookup
noopLogger: Required<Logger>
CLOUDFLARE_TUNNELS_DASHBOARD_URL: string   // 'https://dash.cloudflare.com/?to=/:account/tunnels'
```

`CLOUDFLARE_TUNNELS_DASHBOARD_URL` links to the Cloudflare Zero Trust Tunnels dashboard. The
`?to=/:account/…` form resolves the signed-in account automatically, so no account id is needed.

Types: `Logger`, `TunnelType`, `IngressInfo`, `ActiveTunnel`, `ProgressStage`, `ProgressCallback`,
`TunnelKitOptions`, `TunnelKitEvents`, `TunnelStoreOptions`,
`RemoteTunnelConfig`, `LocalTunnelConfig`, `CloudflaredTunnelEvents`, `ConnectionInfo`, `LoginHandle`,
`LoginCallbacks`, `LoginOptions`, `CreateTunnelOptions`, `CreateTunnelResult`,
`DeleteTunnelOptions`, `DeleteTunnelResult`, `RouteDnsOptions`, `RouteDnsResult`,
`ListTunnelsOptions`, `TunnelListEntry`, `InstallBinaryOptions`, `BinaryStatus`,
`CloudflaredRunOptions`, `AdoptHandle`, `TunnelHealth`, `TunnelHealthState`, `HealthOptions`,
`HealthProbeOptions`, `ProbeContext`, `ProbeOutcome`, `RunRecord`.

### ActiveTunnel

```ts
{
  id: string;               // "quick:<service>" or your supplied id
  type: 'quick' | 'remote' | 'local';
  service?: string;         // resolved local service for quick tunnels; absent for remote/local
  publicUrl: string;        // TryCloudflare URL or https://<first-hostname>
  startedAt: string;        // ISO timestamp
  autoStopMinutes?: number; // quick only; absent/0 means no auto-stop
  name?: string;            // name for remote/local tunnels
  ingress?: IngressInfo[];
  connections: ConnectionInfo[];  // live HA edge connections; empty while coming up, non-empty once serving
  health?: TunnelHealth;    // whether it is actually reachable; absent with health: false
}
```
