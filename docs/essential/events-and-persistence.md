# Events & persistence

A `TunnelKit` instance is a typed `EventEmitter`, and it saves the tunnels you
start by default. Together these two things are what let an application
built on tunnelkit stay in sync with reality and survive a restart without
re-deriving its own tunnel state.

## Events

`TunnelKit` fires these events (full payload shapes in the
[API reference](../reference/api.md#events)):

- **`status-changed`** — fires whenever a tunnel starts, stops, or its
  connections or health state change. Carries the full `tk.list()` snapshot,
  so listening to this alone is enough to build a live "what's running and
  is it reachable" view.
- **`health`** — fires after every health check of a tunnel, with its new and
  previous `TunnelHealth` (see [Health](#health) below).
- **`recovered`** — fires when an unreachable quick tunnel was replaced and
  now has a new URL.
- **`connection`** — fires as a single edge connection to Cloudflare comes up
  or goes down, with per-edge detail (ip, datacenter). Use this when
  `status-changed`'s aggregate view isn't granular enough.
- **`ingress-update`** — fires when a **Remote** tunnel's ingress rules sync
  from the Cloudflare dashboard (see [Tunnel modes](./tunnel-modes.md)).

```ts
tk.on('status-changed', (tunnels) => {
	console.log('Active:', tunnels.map((t) => t.id));
});

tk.on('connection', ({ id, info, status }) => {
	console.log(`[${id}] edge ${status}: ${info.location} (${info.ip})`);
});
```

Each `ActiveTunnel` in a `status-changed` payload carries its own `health`
and live `connections`, so you rarely need to correlate events — `connection`
exists for the cases where you specifically want per-edge detail as it
happens (e.g. a debug log), not as the primary way to track "is it up."

## Health

A running cloudflared is not proof of a working tunnel. Through a network
outage it logs "retrying" and never reports the connection it lost; a quick
tunnel's hostname can be withdrawn while cloudflared stays connected; the
service behind a tunnel can stop while the tunnel itself is fine. So every
tunnel is checked from outside its log: cloudflared's metrics server says
whether it is connected to Cloudflare, and a request to its public URL says
whether that URL actually reaches it. The result is `t.health.state`:
`starting`, `online`, `reconnecting`, `origin-down` or `unreachable`.

```ts
tk.on('health', ({ id, health, previous }) => {
	if (health.state !== previous.state) console.log(`[${id}] ${health.state}`, health.detail ?? '');
});
```

Give `health.probe.verify` a way to recognise your own service, and set
`health.quickRecoverAfterMs` to have an unreachable quick tunnel replaced with
a new URL (`recovered` event). See the
[API reference](../reference/api.md#health) for every option.

The low-level `CloudflaredTunnel` (used internally by every mode) emits its
own, lower-level events — `url`, `connected`, `disconnected`, `config`,
`error`, `exit`, `stdout`, `stderr` — described in
[Advanced usage](../guides/advanced-usage.md#low-level-cloudflaredtunnel).

## Persistence

Remote and local tunnels you start are saved automatically to
`<dataDir>/config.json` (default `~/.tunnelkit/config.json`, written `0600`).
**Quick tunnels are never saved** — they're ephemeral by design.

```ts
new TunnelKit(); // auto-save (default)
new TunnelKit({ store: false }); // disable persistence entirely
new TunnelKit({ store: myTunnelStore }); // bring your own TunnelStore instance
```

Read saved tunnels back through `tk.store`, or restore everything that was
running before a restart in one call:

```ts
const { remotes, locals } = await tk.restoreAll();
```

`TunnelStore` has no dependency on `TunnelKit` — it's a standalone JSON-file
persistence layer you can also use directly (e.g. to build your own "saved
tunnels" UI), which is exactly what the `tunnelkit saved`/`forget` CLI
commands do. See [`TunnelStore`](../reference/api.md#tunnelstore) for the
full method table.

## Where to next

- [Tunnel modes](./tunnel-modes.md) — what gets saved and when, per mode.
- [Binary management](../operations/binary-management.md) — the other piece
  of state tunnelkit manages for you.
- [API reference](../reference/api.md) — exhaustive event payloads and
  `TunnelStore` methods.

## Restarts without dropping tunnels

The store restarts tunnels after your process starts again; with
`persistent: true` they never stop in the first place. Tunnels then run
detached and are recorded under `<dataDir>/run/`:

```ts
const tk = new TunnelKit({ persistent: true });
await tk.adoptAll(); // on start: take over what the previous run left running
tk.detachAll();      // before a planned restart: leave them running
await tk.stopAll();  // on a real shutdown: stop them
```

A quick tunnel adopted this way keeps its URL, which a restarted one cannot.
A process that crashed leaves its tunnels running as well, and `adoptAll()`
picks them up the same way.
