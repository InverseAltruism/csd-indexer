# Indexer: modules, settings, flows and mechanisms

Status: current, 2026-12-06. Moved from `AGENTS.md` on 2026-11-17, with the corrections that commit names. `AGENTS.md`
keeps each rule and the test that pins it; this file keeps how it works. Change both with the code.

The explorer page has its own file, `docs/specs/explorer.md`. The API as integrators read it is `README.md` "The API".

## 1. Modules

TypeScript, run directly by `tsx` (no build step, no native dependencies; CI runs Node 26, `node:sqlite` needs Node 22
or later).

- `src/cli.ts`: the entry. `index` is one sync pass and exit (cron, CI); `run` is the continuous poll loop and the API
  server in one process.
- `src/config.ts`: `CFG` from env, the only `process.env` reader in `src/`. A numeric knob that is empty, zero,
  negative or not a number falls back to its default (`test/config-knob-positive.test.ts`). Section 2 lists the
  settings.
- `src/rpc.ts`: the node RPC client (`/tip`, `/block/height/:h`, and `/key/:addr` for the key check) and multi-backend
  failover.
  - `selectBackend()` picks the reachable backend with the most cumulative chainwork. It is sticky, with a 3-block
    height hysteresis, plus a work-escape (`CSD_RPC_WORK_ESCAPE`, 20 cycles) so hysteresis cannot pin a same-height
    fork with less chainwork.
  - The default backend list [:8789, :8790, :8795] is appended only when `CSD_RPC` is the default.
  - ROUTE-1: a non-primary backend may win on work or height only if its tip header is PoW-valid and hash-bound
    (`tipHeaderPowOk`) and plausible (`contenderPlausible`); both checks are csd-light's. `contenderPlausible` in
    `src/rpc.ts` is the adapter that reads the local anchor and passes `CFG`: a delta cap (`CSD_RPC_MAX_AHEAD`, 128)
    plus an LWMA ease factor (`CSD_RPC_MAX_EASE`, 16), anchored on the indexer's own stored headers (the newest
    stored block, at depth 0; never the live primary), so a real min-difficulty header claiming huge chainwork cannot
    capture the feed while a genuinely-ahead honest secondary still wins. Kill switch `CSD_RPC_ROUTE_PLAUSIBILITY=0`,
    read once at start.
  - ROUTE-1 decides which backend is read and checks only the contender's tip header. Two cases stay open to a
    configured backend that answers falsely, and are accepted because every configured backend is one of the
    operator's own nodes (README "Honest limits"): a backend that serves a real header at a higher height than it
    holds, with an invented `/tip` chainwork, can win the selection; and once active, its bodies are not checked
    against their headers and its `/tip` chainwork is what the regression guard compares, so an invented figure is
    stored with its blocks and the guard holds every later pass while the honest nodes present less work than that
    figure; the repair is a re-index from empty.
  - A `/tip` whose height is not a non-negative integer leaves that backend out of the selection, and from the active
    backend it fails the pass (`test/rpc-tip-height.test.ts`).
  - The route delta cap grows with the local tip's age at `CSD_RPC_BLOCK_SECS` (120) per block; the tip-header fetch
    for a contender times out after `CSD_RPC_POW_TIMEOUT` (5000 ms).
  - Every serial-poll read is bounded by an AbortSignal timeout, so a backend that stalls `/block` cannot wedge the
    loop. A state read (`/block/height/:h`, `/key/:addr`) waits `CSD_RPC_TIMEOUT` (25 s), above upstream's settle
    wait: from its `aefb6dc` a node holds such a read up to 20 s while it applies blocks, then answers or says busy.
    `/tip` and `/rules`, which the node answers at once, wait 5 s (the selection probe's timeout), or `CSD_RPC_TIMEOUT`
    when that is shorter (`tipTimeoutMs`), so a node that answers its tip and hangs on blocks holds a pass by its block
    reads only. A busy answer to the sync pass's `/tip` ends the pass as busy, as on a block read.
  - A busy answer is a 503 whose body has `ok: false` and either the code `SCAN_BUSY` or `SCAN_TASK_FAILED` (the load
    shed or failed task of a chain walk, as on `/block/height/:h` when the node's height index is stale) or no code
    (upstream's settle wait, `busy: blocks are being applied`). `getJson` and `nodeRead` throw `NodeBusyError` for
    it; any other 503 stays a failed read (`test/node-busy.test.ts`).
- `src/db.ts`: one async `Store` interface with two backends, selected only by `CFG.pg` (`store()`).
  - `SqliteStore` is node:sqlite's `DatabaseSync` in WAL mode. `PgStore` is a pg Pool with `?` to `$n` translation and
    exact int8 and NUMERIC parsers. A reader's store call fails fast with "indexer db pool saturated" once
    max(64, pool size x 8) calls already wait for a connection (`test/pg-acquire-guard.test.ts`).
  - The block writer has its own pool of one connection, outside the readers' pool and their wait cap: `syncOnce`
    runs every store call of a pass in `asWriter`, an AsyncLocalStorage scope that `store()` reads, so a read flood
    can neither refuse nor queue a block write (`test/pg-writer-connection.test.ts`). The process holds at most
    `CSD_INDEX_PG_POOL` + 1 connections. On SQLite the writer and the readers share the one connection.
  - Tables: `blocks`, `txs`, `outputs`, `address_history`, `proposals`, `attestations`, `tx_repeats`, `meta`. Every row
    carries `height` (the reorg invariant). `tx_repeats(height, pos, txid)` lists the block positions whose txid has
    its rows at an earlier place (section 5, First occurrence).
  - The two exceptions are the derived per-address tables `coinbase_totals` and `address_totals` (section 5, Derived
    totals).
  - Exact-integer policy: a number within 2^53, a bigint past it, never lossy, from the parsed block on (`res.json()`
    in `src/rpc.ts` rounds a node value above 2^53 before `safeValue`; no output holds that much).
  - Four additive, idempotent transport indexes sit in the shared DDL constant and are applied at boot on both
    backends like every other index: `blocks(hash)` for the header-batch lookups, and `outputs(height)`,
    `outputs(spent_height)` and `address_history(height)` for the write and unwind paths
    (`test/schema-indexes.test.ts`).
  - `idx_out_addr_unspent` on `outputs(addr, COALESCE(spent_txid, ''), height, txid, vout)`, which `/address/:a/utxo`
    seeks with `COALESCE(spent_txid, '') = ''`, an equality both planners use for the page order, so a page reads the
    page (`test/address-utxo.test.ts` pins the plan on both backends). On Postgres the statistics object
    `st_out_addr_unspent` on the same pair keeps the planner from estimating a miner's few unspent outputs as
    thousands and walking `outputs(height)` instead. Its statistics target is 250 (75,000 sampled rows, 250 pairs): at
    the default a miner's pair fell out of the list in 2 of 60 ANALYZE runs on the plan test's table, at 250 in none
    of 200. A start on a database without them builds the index and the object in the DDL transaction, and when the
    object holds no data yet (`pg_stats_ext`, which the table owner can read) runs `ANALYZE outputs` in a transaction
    of its own; autovacuum keeps it current. On a scratch Postgres 16 with 300,000 outputs, as a non-superuser owner:
    the DDL with the index 1.8 s, the ANALYZE 2.8 s, the whole first start 8.38 s (0.3.13: 3.83 s); SQLite's first
    start 1.02 s (0.3.13: 0.69 s). Every store call waits for the start. 0.3.13 opens such a database and leaves both in
    place.
  - Three feed indexes, `FEED_INDEX_DDL` in the same DDL: `proposals(domain, height)`, `proposals(height)` and
    `attestations(height)`, which the chain-order feeds walk from the cursor (section 4). A start on a database that
    lacks them builds them (`test/feed-page-plan.test.ts`). The boot DDL is one multi-statement string, which
    Postgres runs in one transaction, where `CREATE INDEX CONCURRENTLY` is refused: each build holds a SHARE lock on
    its table, so reads go on and writes wait until the DDL commits. The writer is the indexer process itself, and it
    writes only after the DDL.
  - A start on Postgres runs the DDL, `ANALYZE outputs` when the statistics object holds no data yet, and the totals
    rebuild, each in its own transaction (`bootTx`) with `SET LOCAL statement_timeout = 0`, since an index build,
    the ANALYZE and the rebuild grow with the rows, and
    `SET LOCAL lock_timeout` of `BOOT_LOCK_TIMEOUT_MS` (5 s), so a lock another session holds (an open write
    transaction, a `VACUUM FULL`, a hand-run `LOCK`) fails the start with "the start waited 5000 ms for a lock
    another session holds" after at most 5 s per lock, and the next store call starts again; ordinary statements keep
    the 30 s statement timeout. The DDL locks six tables (SHARE) and the rebuild the two totals tables (SHARE ROW
    EXCLUSIVE), and reads the others (ACCESS SHARE, which waits only for ACCESS EXCLUSIVE). SQLite has no statement
    timeout; a start waits `busy_timeout` (5 s) for another process's write lock and fails with "database is locked",
    and the next `store()` opens it again (`test/boot-rebuild-timeout.test.ts`).
- `src/indexer.ts`: the sync engine. `syncOnce()` (chainwork regression guard, then `reconcileTipWindow`, then the
  forward scan), `writeBlock()` (one db transaction per block, self-clearing per height; each record's author and
  each coinbase's miner, section 5), `unwindAbove()` (reorg undo), `findReorgAncestor()`. The anti-wedge parsers
  `safeValue`, `safeEpoch` and `clampInt`.
- `src/decode.ts`: the address from a script_pubkey (csd-crypto's, re-exported), tx classification (Coinbase,
  Propose, Attest, Transfer), and `storableText`, the stored form of a Propose's domain and uri. Nothing reads a
  signature area, a coinbase's included: the miner's text, which the node shows after 41 bytes when byte 8 is 1 (the
  layout of H), is neither stored nor served, so that layout changes nothing here.
- `src/merkle.ts`: Electrum-format merkle proofs built with csd-codec's `merkleBranch` (the same function the L0 light
  client folds). It returns the PoW-committed header root, never a self-recomputed one: a block stored without a
  header root gives no proof (`test/indexer.test.ts`).
- `src/queries.ts`: the read-side SQL; `amt()` and `jsonSafe()`, the bigint to JSON-safe serialization; the `heightOk`
  guard.
- `src/analytics.ts`: `/analytics/{miners,richlist,supply,series,payouts}`. The emission schedule is single-sourced
  from csd-codec. `memoByTip` memoizes per tip: the promise is cached before it settles, so concurrent reads share one
  computation, and a rejected one is dropped. The rich list is read once per tip at 500 and each `?limit` slices it
  (`test/analytics-memo.test.ts`). `/analytics/series` reads only its buckets' end rows and start row by primary
  key: on `1d`, `7d` and `30d` at most 201 for 1 to 200 equal buckets, so a tip's memo holds at most 3 x 200 such
  entries; on `all` the buckets are 720-block steps counted back from the tip, `points` is not keyed, and its one
  entry reads about n/720 + 1 rows of an n-block chain, an IN list that grows by about 365 parameters a chain year,
  far under the bind limit of either engine (`test/analytics-series.test.ts`). `/analytics/payouts` keeps the same
  cache per asked address under a fixed count (section 4).
- `src/keys.ts`: the key map (section 5, Key map), folded on read from `proposals` rows; `/key/:a` and `/exposure`.
- `src/keycheck.ts`: the comparison of the key map with the node's `/key`, run by `cli.ts run` between sync passes
  (section 5, Key map).
- `src/server.ts`: the Express app and every route. The error wrapper `h()` never leaks a pg DSN, SQL or a path.
  `/address/:a` reads one `address_totals` row, whatever the address holds, since anyone can add outputs to any
  address. The list endpoints (`/address/:a/txs`, `/address/:a/txs/chain/:last`, `/block/:hash/txids`, `/block/:hash/txs`)
  and `/tx/:id` read their answer in one statement (`q.addressTxPage`, `q.txsWithOutputs`, `q.blockTxidsByHash`,
  `q.blockTxsByHash`), so a request holds one pool connection (`test/address-fanout.test.ts`;
  `docs/incidents/README.md` 10) and reads one view: a block a reorg removes answers 404, never an empty list or
  another block's list under its hash. `/tx/:id/merkle-proof`, `/tx/:id/status` and `/blocks/tip/hash` are one
  statement each; `/health`, `/proposal/:id` and the analytics computations read several statements inside
  `snapshot()` (`src/db.ts`), one REPEATABLE READ transaction on Postgres and one deferred transaction on SQLite,
  whose WAL snapshot also holds against a separate `index` process (`test/snapshot-reads.test.ts` commits a reorg's
  unwind on another connection after each statement of each route; `test/pg-reorg-read-race.test.ts` races readers
  against reorg swaps on Postgres). A snapshot costs two round trips on Postgres (about 0.1 ms on a local socket),
  which is why the hot routes are single statements instead.
- `src/stream.ts` and `src/events.ts`: the event bus, the SSE firehoses and WS `/ws`.
  - Caps: 500 SSE connections (`CSD_INDEX_MAX_SSE`), 500 WS clients (`CSD_INDEX_MAX_WS`), 1000 subscription keys
    (`CSD_INDEX_MAX_SUB`), a 4 MiB outbound buffer per SSE or WS connection (`CSD_INDEX_MAX_SSE_BUFFER`; past it the
    connection is dropped, a WS socket with `terminate()`; `test/sse-overflow.test.ts`, `test/ws-bounds.test.ts`),
    64 KiB per WS frame (ws's `maxPayload`, refused with 1009 before it is buffered).
  - A WS subscription key longer than any an event carries adds nothing: a domain over csd-codec's `MAX_DOMAIN_BYTES`
    (128) UTF-8 bytes, an address over 42 characters, a proposal id over 66. With the key cap this bounds what one
    connection holds, and so the ack, which echoes the whole subscription (`test/ws-bounds.test.ts`).
  - Pongs: ws's automatic pong is off (`autoPong: false`), since it is written outside `boundedSend`. The `ping`
    listener echoes the ping's payload only while nothing is queued for the socket (`bufferedAmount === 0`), so a
    client that pings and never reads holds at most one pong and keeps its socket. A ping is answered when nothing is
    queued for the connection; a client behind its own queued bytes, typically right after a large ack, can miss a
    pong. A frame ws emits after `terminate()` (the rest of a chunk it had read) returns at the handler's first
    line, so a dropped socket costs no further acks (`test/ws-bounds.test.ts`).
  - Worst case, with the defaults: one WS connection queues at most the outbound bound plus the frame that crossed it.
    The largest frame is the ack at the key caps with every key at its bound and built only from the 27 control
    characters JSON writes in six bytes (`\u00XX`), the most it writes for one UTF-16 code unit: 1,425,077 bytes
    (`test/ws-bounds.test.ts` prints it), so a connection queues at most 4,194,304 + 1,425,077 = 5,619,381 bytes. Its
    keys are at most 472,000 bytes of string data (1,000 keys per category of at most 128, 42 and 66 UTF-16 code units,
    two bytes each). `CSD_INDEX_MAX_WS` caps connections at 500, so the WS side can queue up to 2,809,690,500 bytes
    (2.62 GiB) and hold up to 236,000,000 bytes of keys, plus the kernel's socket buffers; each SSE connection has the
    same outbound bound and `CSD_INDEX_MAX_SSE` caps them at 500 as well. A self-host sizes these for its memory:
    lower `CSD_INDEX_MAX_WS` and `CSD_INDEX_MAX_SSE` first, and keep `CSD_INDEX_MAX_SSE_BUFFER` above the largest ack,
    or a reading client at the key caps can be dropped by its own ack.
  - The process has no uncaughtException handler, so nothing a client sends may throw out of the WS listeners. The
    message handler checks the frame's shape and closes only its own socket (1011) on a throw. Every socket, one
    refused over the client cap (1013) included, gets an `error` listener first thing, since ws emits a protocol error
    (an oversize frame, invalid UTF-8) on the socket before closing it and still reads the frames a refused socket
    sent before its close (`test/stream.test.ts` runs the server in a child process for these).
- `public/explorer.html`: the single-file explorer served at `/` (`docs/specs/explorer.md`).

Repo-root `csd-index.db{,-shm,-wal}` are gitignored dev artifacts; a real deployment keeps its data in its own db file
or in Postgres.

## 2. Settings

`README.md` "Run your own" lists the settings an operator usually sets: `CSD_RPC`, `CSD_INDEX_DB`, `CSD_INDEX_PG`,
`CSD_INDEX_PG_SCHEMA`, `CSD_INDEX_PG_POOL`, `CSD_INDEX_LISTEN`, `CSD_INDEX_FROM`, `CSD_CONFIRMATIONS_FINAL`,
`CSD_INDEX_CHECKPOINT_FLOOR`, `CSD_INDEX_CHECKPOINT_FILE`, `CSD_KEY_RECORDS_FROM`, `CSD_PQ_HEIGHT`,
`CSD_KEY_CHECK_SECS`, `CSD_KEY_CHECK_MAX` and `CSD_KEY_CHECK_BUDGET_MS` (`test/docs-env.test.ts` checks that table and the Dockerfile against `src/config.ts`). The others `src/config.ts`
reads:

| Setting | Default | Meaning |
|---|---|---|
| `CSD_RPC_BACKENDS` | `CSD_RPC`; with the default `CSD_RPC`, also :8790 and :8795 | failover backends, primary first |
| `CSD_INDEX_POLL` | 15 | seconds between sync passes |
| `CSD_STALE_SECS` | 600 | seconds since the tip block's time before `/health` reports `stale` |
| `CSD_INDEX_WORK_GUARD` | on | `0` turns the chainwork regression guard off |
| `CSD_RPC_TIMEOUT` | 25000 | milliseconds before a node state read (`/block/height`, `/key`) is aborted; above a node's 20 s settle wait; `/tip` and `/rules` wait 5000 or this when shorter |
| `CSD_RPC_WORK_ESCAPE` | 20 | cycles the active backend may stay below the best chainwork before a forced switch |
| `CSD_RPC_MAX_AHEAD` | 128 | ROUTE-1 delta cap: blocks a contender may claim beyond the local tip |
| `CSD_RPC_MAX_EASE` | 16 | ROUTE-1 ease factor: how much easier than the local target a contender's tip may be |
| `CSD_RPC_ROUTE_PLAUSIBILITY` | on | `0` turns the plausibility gate off |
| `CSD_RPC_BLOCK_SECS` | 120 | target block spacing for the wall-clock-aware delta cap; never used for consensus |
| `CSD_RPC_POW_TIMEOUT` | 5000 | milliseconds before a contender's tip-header fetch is aborted |
| `CSD_INDEX_MAX_SSE` | 500 | SSE connection cap |
| `CSD_INDEX_MAX_WS` | 500 | WS client cap |
| `CSD_INDEX_MAX_SUB` | 1000 | subscription keys per WS client and category |
| `CSD_INDEX_MAX_SSE_BUFFER` | 4194304 | bytes of outbound buffer per SSE or WS connection |
| `CSD_KEY_CHECK_SECS` | 600 | seconds between two runs of the key check (in `run`) |
| `CSD_KEY_CHECK_MAX` | 256 | addresses with a proposal in the key topic one run of the key check compares at most; below 2 (one half of the split empty) the default |
| `CSD_KEY_CHECK_BUDGET_MS` | 30000 | milliseconds one run of the key check may take, a quarter of the 120 s block interval |
| `CSD_CONFIRMATIONS_DISPLAY` | 3 | read, consulted by nothing |
| `CSD_INDEX_BATCH` | 200 | read, consulted by nothing |

Read by tests and gates only: `CSD_INDEX_API` (the base the live gate reads, default http://127.0.0.1:8793),
`EXPLORER_BROWSER_REQUIRED`, `PLAYWRIGHT_CHROMIUM` and `PLAYWRIGHT_CORE` (`test/explorer-browser.test.ts`).

## 3. Flows

Block ingest (`syncOnce`): select the backend, run the chainwork regression guard, `reconcileTipWindow()`, then scan
forward from `indexedHeight()+1`, one `writeBlock` per height. `writeBlock` runs in a single db transaction: clear any
prior contents of that height, insert the block row (the node-reported chainwork as TEXT), resolve inputs against the
indexer's own `outputs` table (the electrs model, zero extra RPC), write outputs, spends, `address_history` and the
Propose and Attest app rows; a txid `txs` already holds gets one `tx_repeats` row and nothing else. Events emit only
near the tip, once per block when it is written, with the status of the block's depth at that moment: confirmed at
`finalDepth` (6) or deeper below the node's tip, else tentative. An event is not sent again when its block deepens.

Reorg undo: two detectors. (a) `reconcileTipWindow` catches equal-height and lower-height reorgs (heavier in chainwork
but not taller, possible under LWMA) by walking down to the last converged hash; (b) `findReorgAncestor` catches a
taller block with a mismatched prev. Both call `unwindAbove(ancestor)`: DELETE above the ancestor on every table,
un-spend outputs whose spender was orphaned, reset the tip meta, emit a reorg event, replay forward. Never unwind on
absence of evidence (a null block from the node aborts the pass); deep reorgs follow to the scan floor instead of
throwing. A busy answer to any block read of the pass (`NodeBusyError`) ends the pass at that read: nothing is written
from it, the pass reports what it wrote before, and the next poll asks again; the first busy pass of a stretch and
the first pass after it log one line each. Before, a busy answer was a block the node does not hold, and the tip
window's walk went on asking the busy node for each height of the window (`test/node-busy.test.ts`).

## 4. API: maintainer notes

The endpoint list for integrators is `README.md` "The API"; keep it in step with `src/server.ts`.

- Esplora core: `/blocks/tip/height` answers 503 on an empty index; `/block/:hash[/txids|/txs]`; `/tx/:id[/status]`;
  `/address/:a[/txs|/txs/chain/:last]` with a (height, txid) keyset cursor; `/address/:a/utxo` in pages of 1,000 with
  an `after=<height>:<txid>:<vout>` keyset (`test/address-utxo.test.ts`); `chain_stats.utxo_count` on `/address/:a`,
  which the explorer shows instead of reading `/utxo`; `/tx/:id/merkle-proof`.
- Waiting rewards, only with `CSD_PQ_HEIGHT` (H) set: a `/utxo` row carries `waiting` and `chain_stats` carry `waiting`
  (`queries.ts` `rewardWaits`: the block after the tip is at H or above and below the reward's height plus
  `COINBASE_MATURITY`, 100). The page reads, in its one statement, whether each row's transaction is a coinbase and the
  tip (`UTXO_PAGE_MARKED_SQL`, the same seek on `idx_out_addr_unspent`, `test/address-utxo.test.ts`); `/address/:a`
  reads its totals row and the address's unspent outputs of the last 100 blocks in one `snapshot()`. With H unset both
  answers are as before, field for field (`test/address-utxo.test.ts`, `test/reward-wait.test.ts`). A repeated
  coinbase keeps its first height here (first occurrence) where the node's coin takes the later one; repeats are
  historical, far below any H. `COINBASE_MATURITY` is csd-codec's.
- CSD extras: `/domains` (the `DOMAINS_MAX` domains with the most proposals: a domain costs one transaction's fee, so
  their number has no bound; `test/domains-order.test.ts`); `/domain/:d/proposals`; `/proposal/:id[/attestations]`, keyset-paginated, which is how the
  CairnX resolver fetches complete attestation lists; `/blocks/at-or-after/:time` (the lowest height whose time is at
  or after, over `idx_blocks_time`); `/proposals` and `/attestations` (chain order, a snapshot block `at` and an
  `after=<height>:<pos>` keyset that needs the hashed snapshot `at=<height>:<hash>` (400 without, and 400 for a
  position above `PG_INTEGER_MAX`, the range of the 4-byte `txs.pos` on Postgres, which a position in a block of at
  most 2,000 transactions never reaches; `test/feed-cursor-range.test.ts`), 409 when a reorg
  reaches the snapshot; `format=2` adds each row's transaction's outputs by a LEFT JOIN on `outputs` around the
  page statement, after its LIMIT, so a page stays one statement; `test/chain-feeds.test.ts`). The cursor, the
  snapshot bound and the LIMIT apply inside the row source, which walks a feed index (section 1) in height order
  from the cursor, reads each row's position from `txs` and sorts only within a height, so a page of proposals, or
  of attestations without `domain`, reads its rows and the rest of the heights at its two ends, whatever the feed's
  size. An attestation's domain is its proposal's, which no attestations index holds, so a domain's attestation
  page has two arms in its one statement, and a CTE gives one of them the page's limit and the other a limit of 0,
  which both engines read once and stop at before the arm runs. A domain with fewer than `FEED_DOMAIN_SMALL` (one
  full page) proposals and attestations is read from its proposals, bounded by that count whatever the chain's
  size; a larger one walks attestations by height and probes each one's proposal, reading every domain's
  attestations in the page's height range, which for a domain with many proposals and few attestations is up to all
  of them. CROSS JOINs fix SQLite's join order (without per-domain statistics it reads every domain from its
  proposals); Postgres orders each arm's joins by its statistics. `test/feed-page-plan.test.ts` pins the plans and
  the executed work (SQLite VM steps, Postgres rows read); `test/feed-page-equivalence.test.ts` compares every
  request shape, through either arm, with the statement the feeds ran before (`test/_feed-page-legacy.ts`, kept for
  that comparison only);
  `/address/:a/reputation` (aggregates over the newest 200
  attestations; past that `truncated: true` and a `note` naming the window; `test/reputation-window.test.ts`);
  `/analytics/*`; `/key/:a` and `/exposure` (section 5, Key map).
- `/analytics/payouts?addrs=&window=`: per asked address, the transactions in the window that the address authored
  (`txs.signer`), coinbases aside, with an output to another address: their count, the distinct other addresses, the
  sum paid to them, the 10 largest payees and the first and last height. Change back to the address and outputs
  with no address are not counted. It reads rows the index already holds (`txs`, `outputs`) and has no table or
  index of its own, so unwind and replay need nothing. The list is 1 to 16 comma-separated addresses, counted as
  sent (a repeated address counts again), then lowercased, made distinct and sorted; anything else is 400
  `{ ok: false, error }`. The window is `/analytics/miners`'s. Two statements an address, one address at a time
  inside one `snapshot()`, so a request holds one connection: on SQLite a seek on `idx_txs_signer` and on the
  outputs primary key (the test pins the plan), on Postgres what the planner picks. `idx_txs_signer` holds no
  height, so a read walks the address's `txs` rows of every height, then the outputs of the window's payouts, which
  the grouping by payee sorts. A sum is two sums joined by `joinSum`, as in `address_totals`, so a sum past 2^63 is
  exact on both backends. The memo holds 256 payers of the tip, each under its address and height range, the least
  recently read dropped first: no canonical form bounds the addresses a caller names, so a fixed count bounds the
  memo, and the answer is put together per request from it. Two windows that cover the same heights, and two lists
  that share an address, share entries. Measured on an address with 100,000 payout transactions of 20 payees each
  (2.1 million outputs) and 50,000 coinbases, the first read at a tip: SQLite about 0.08 s for `1d`, 0.9 s for
  `30d` and 4.7 s for `all`; Postgres 16 at its default settings about 0.15 s, 2.0 s and 6.3 s. A repeated read is
  a memo hit. `test/analytics-payouts.test.ts`.
- `/health`: version, backend, indexed_height, chainwork, stale; counts memoized per tip; `checkpoint_floor`;
  `authorHold`, the block the last sync pass held (section 5, Authors; `test/author-hold.test.ts`); `key_records_from`,
  `pq_height` and `keyCheck` (section 5, Key map);
  `build.commit`, the HEAD read once at start through `git -c safe.directory=<tree>`, since the user the process runs
  as may not own the checkout, and "unknown" on any failure (`test/health.test.ts`).
- SSE `/stream/*`, WS `/ws`.

## 5. How the invariants work

Chainwork regression guard and checkpoint floor. The guard holds when the node presents less accumulated chainwork
than the indexed tip (strict `<`) and fails closed when the node's chainwork is missing or unparseable; the floor is
the backstop under it. The floor is `CSD_INDEX_CHECKPOINT_FLOOR` when it is a positive number, else the number in
the file `CSD_INDEX_CHECKPOINT_FILE` names when that variable is set (the whole file, trimmed, must be one positive
number), else the built-in 38142 (`CHECKPOINT_FLOOR_DEFAULT`). An empty, zero or negative floor value falls through to
the file; a named file that is missing, unreadable or holds anything else gives the built-in and one warning line at
start naming the path, and `/health` then reports `checkpoint_floor` 38142. The repo names no file of its own: one is
read only when the operator names it, so an operator who keeps one checkpoint file moves the floor at the next
restart without editing the unit. `docs/incidents/README.md` 1 is why both
exist.

Anti-wedge clamps. `safeValue` clamps to int64 max: an over-range bind throws inside `writeBlock`, the transaction
rolls back, and the same block poisons every poll, a permanent wedge. `safeEpoch` clamps an `expires_epoch` above 2^53
to a non-safe-integer sentinel; using `clampInt` there forked the live resolver against SPV replay
(`docs/incidents/README.md` 2). `clampInt` is only legal for app integers compared against small exact enums.

First occurrence. A txid has one row in `txs`, `proposals` and `attestations`, and its outputs one row each, at the
lowest height and position the indexed chain holds it (the rule is csd-sdk `packages/cairnx/CONVENTION.md` section 32,
M4).

- `writeBlock` reads `txs` first: a txid it already holds, from a lower height or from earlier in the block, is listed
  in `tx_repeats` and writes nothing else (no row moves, no spend marker, no `address_history` row, no proposal or
  attestation event), and an output keeps its first spender.
- `blockTxids` and `blockTxs` read `txs` and `tx_repeats` together, so each block lists every transaction it holds and
  the merkle proofs built from that list fold to its header root.
- After an unwind and replay the tables equal a fresh index of the chain that is left. That rests on `syncOnce`
  writing heights in ascending order without a gap, writing no height below the stored tip while the `meta` tip
  pointer (`indexed_height`) is at most one below the highest stored block, and starting at `CSD_INDEX_FROM` (default
  0; above 0 a txid's place is its first occurrence at or above it).
- Nothing in `src/` sets the pointer lower (`unwindAbove` writes it, and `writeBlock` when `syncOnce`
  writes a block forward, each inside its own transaction, so the pointer and the stored top cannot part
  (`test/tip-pointer-atomic.test.ts`); `resetStoreForTests` drops it with every table). A pointer deleted or set back by hand over stored
  blocks makes `syncOnce` rewrite stored heights in place, which does not end in a fresh index's tables: re-index
  from empty instead.
- An output a later occurrence creates again stays one row in its first state, so balances, the UTXO list and
  `coinbase_totals` count it once (`test/first-occurrence.test.ts`, `test/first-occurrence-floor.test.ts`).

Authors. A record's author (`txs.signer`, `proposals.proposer`, `attestations.attester`) is the owner of the coin input
0 spends, whatever the signature area's form: the node validated the block, so the coin decides. `writeBlock` reads
that coin from the index's own `outputs` (the same lookup the fee uses, with no unspent filter, so a coin spent before
or a txid's first occurrence still answers), never the key hash in the signature area and never output 0's payee.

- A record whose input 0 coin cannot be read (no input, a coinbase input, a coin the index does not hold, a coin
  that pays no address) makes `writeBlock` throw `AuthorHoldError` inside its transaction, so nothing of the block is
  stored. `syncOnce` stops the pass below that block, keeps `{ height, txid, reason }` for `/health`'s `authorHold`,
  and clears it when a later pass writes a block. From height 0 every coin a valid block spends is in the index, so a
  hold means the index and the node disagree, and the field is there for a watchdog to alert on. With a start above height 0
  (`CSD_INDEX_FROM`), any coin the index does not hold gives the record no author instead of a hold, since a coin
  below the start and a missing one look alike (`test/first-occurrence-floor.test.ts`).
  `test/indexer.test.ts`, `test/author-hold.test.ts`.
- The coinbase is no record. A coinbase input is csd-codec's exact sentinel (`isCoinbaseInput`); the coinbase is the
  transaction at position 0, and its output 0's payee is its miner, in `txs.miner` (null on every other row), which
  `/analytics/miners` groups by. Its `signer` repeats the miner for readers that predate the field. A start adds the
  column to a database without it and gives each coinbase row without a miner its miner and signer from its output 0
  (`test/miner-column.test.ts`).
- The event stream's attestation carries the attester `writeBlock` stored for it.

Derived totals. `coinbase_totals` and `address_totals` are the two tables whose rows carry no `height`. They are
rebuilt from the rows at every boot (on Postgres in one transaction without the 30 s statement timeout,
`test/boot-rebuild-timeout.test.ts`) and kept equal to their aggregate inside every `writeBlock` and `unwindAbove`
transaction, under one Postgres lock on both (`TOTALS_LOCK`).

- `coinbase_totals` is the count and sum of coinbase outputs (`test/coinbase-totals.test.ts`).
- `address_totals` is what `/address/:a` serves: output and unspent counts, funded and spent sums, distinct txids in
  `address_history` (`test/address-totals.test.ts`). It holds each sum as two columns, the sums of value >> 32 and of
  value & 0xFFFFFFFF (`joinSum`), so no sum overflows int64 below 2^31 outputs per address.
- Writes move `address_totals` by the share of the written heights (`ADDRESS_AT`). That is exact for the transaction
  count because all `address_history` rows of one (addr, txid) sit at the txid's height, for rows written by 0.3.9 or
  later. 0.3.7 kept the history rows of a repeated txid at both heights; an unwind over them serves a count one short
  until the next start, and such a database is re-indexed from empty.

Stored text. A Propose's domain and uri pass `storableText` where `src/rpc.ts` `blockByHeight` reads a block, so both
backends store, serve and emit one string. A stand-in is needed because Postgres TEXT refuses U+0000 and node:sqlite
reads TEXT back only up to it; U+0001 stands in for U+0000 because JSON refuses both unescaped
(`test/storable-text.test.ts`). `test/_reconcile.mjs` compares the node's domains after the same replacement.

Determinism deps. csd-codec, csd-crypto and csd-light are exact-pinned in `package.json`, no carets (a CI step, run by
`test/ci-workflow.test.ts`). csd-light is the ecosystem-pinned source of the ROUTE-1 checks (`tipHeaderPowOk`,
`contenderPlausible`), of the LWMA window they anchor on (`expectedBitsFromWindow`) and of the key record fold
(`applyKeyRecords`, `keyRecordCommitment`). A floated version is a
determinism fork seam across the ecosystem. A dep bump must also move `version`, so one version string never denotes
two determinism-dep sets.

Key map. A key record is a Propose in csd-codec's `KEY_RECORD_DOMAIN` whose text is exactly `KEY_RECORD_URI`, whose
expiry fits 32 bits and whose transaction carries K in its locktime (csd-light `keyRecordCommitment(tx, K)`; with K
unset there is none). Every row of that shape whatever its locktime (`keyRecordShapeCommitment`) is an entry of the
fold, as csd-light's `applyKeyRecords` reads them, and only key records are listed in `/key/:a`; its author is the row's `proposer`, the owner of the coin input 0
spends (Authors, above), and it has a place at each height and position a block holds it: its `txs` row's and every
`tx_repeats` row's. A record is held twice when it spent a coinbase output that a repeated coinbase made again; the
node counts it at its first place only, and so does the map, which gives the fold every place with the row's txid
(`test/key-map.test.ts`). `tx_repeats` has no index on `txid`: its
rows come only from repeated coinbases and what spends them, which only miners make. One address's rows are a seek on
`idx_prop_domain_proposer` (`proposals(domain, proposer, height)`, `KEY_INDEX_DDL`, built at start like every index)
and a key lookup in `txs` per row (`test/key-plan.test.ts` pins the plan on both backends). `/key/:a` folds every
record of the address and lists the first `KEY_RECORDS_MAX` (1,000), with `records_total` and `records_cut`;
`/exposure` folds the whole topic and keeps no record list. A row the fold refuses alone (csd-light's
`keyRecordShapeCommitment` throws on a `payload_hash` that is not 32 bytes, which our node never writes: it is a 32-byte array printed as 0x
and 64 hex digits; the fold refuses a txid that is not 0x and 64 hex digits) is counted as `records_unreadable` and left out, so it takes no other record or route down
(`test/key-map.test.ts`). `src/rpc.ts` `blockByHeight` lowercases a transaction's txid, its inputs' txids and an
attestation's `proposal_id`, so the store compares and joins ids as one text (`test/txid-case.test.ts`). `src/keys.ts` reads the places of the domain's rows in
chain order, leaves out a row with no author, and folds each address's rows with csd-light's `applyKeyRecords` in
one call, which reports through `onBind` the records that bound (one row a call costs the square of the address's
record count; `test/key-plan.test.ts` folds 20,000 records of one address under a 5-second bound), under `CFG.keyRules`
(K from `CSD_KEY_RECORDS_FROM`, H from `CSD_PQ_HEIGHT`, each csd-codec's `KEY_RECORDS_FROM` or `PQ_HEIGHT` when unset,
parsed and checked against the fold's own rule check at start; a value that is not a height, a setting that differs
from a height the codec names, or a pair no node build can have stops the start). Nothing is stored apart from the rows,
so an unwind, a replay or a change of K or H at a restart give the map a fresh index gives. The one stored input the
map has beyond the payload is `proposals.locktime`, each Propose's transaction locktime as `writeBlock` reads it
(`decode.ts` `txLocktime`: a u32, else NULL). A database an older release wrote gains the column at start with every
row NULL, never 0 (`db.ts` `ADDED_COLUMNS`), and nothing fills them: such a row lies below K, since 0.3.24 runs
before any K is named, and below K no record counts whatever its locktime. An index upgraded from a release before
0.3.24 after K is named reindexes from empty. The proposal routes serve the proposal fields by name and leave the
locktime out, so an index that ran an older release answers them as a fresh one does. `/key/:a` serves each listed
record's `locktime`, which is K, since only a key record is listed (`test/proposal-locktime.test.ts`). The fold is
handed each row's locktime. A key topic row whose locktime is NULL at or above K, with K set, may be the record that
binds its author, whatever its payload reads as (the test comes before any test of the payload): the address's fold
is refused as a whole, as for rows out of chain order, so its records count in `records_unreadable` and its key is
null, and the explorer says it could not check. Below K, or with K unset, no record counts whatever its locktime, and
such a row is folded as 0, which is no key record.
Folding each author's rows apart equals one fold over every row, because the rule reads and writes only the author's
entry; a record `binds` when the fold reports through `onBind` that it set the author's binding, and the commitments an
address has had are its records that bind. The fold takes a transaction and reads only its payload, its locktime and
its txid; the index holds no transaction bytes, so the fold gets a transaction built from the payload and the row's
locktime, and a binding's txid is the row's. `test/key-map-vectors.test.ts` runs csd-vectors' frozen fold cases through `rpc.blockByHeight`,
`writeBlock` and the fold, and the refused rule pairs through a start; `test/key-map.test.ts` runs a chain through
`syncOnce`, the routes, a reorganization and `/exposure`; `test/key-map-floor.test.ts` a record with no author.

The key check (`src/keycheck.ts`) reads the node's `/tip`, chooses its addresses at the index's tip in one snapshot,
and goes on only when the two tips are one block (an answer read after it names the node's tip in any case). It chooses up to `CSD_KEY_CHECK_MAX` addresses with a proposal in the key topic: half
with the newest record (`MAX(height)` per author) and half the next addresses in address order after the last one the
previous comparing run had answered, from the first address again at the end (`topicAuthors`); a process starts that
cursor at a random address. It folds only their records, and adds `KEY_CHECK_SAMPLE` (16) addresses of
`address_totals` with no key record, drawn at random, whose binding is null without a fold. It reads `/rules` and goes
on only when its `switch_on_height` is H. It asks `/key/<addr>` for one slice address, one of the newest and one of
the sample in turn, the list that leads moving on each run and the newest starting where the last run's answered
newest left off, then, when it compared an answer that names no tip, reads `/tip` again. A run cut short therefore moves both the slice and the newest on, every
author is asked about within a bounded number of runs that each get two answers, and a node that answers one read per
run still gets each list asked first in turn. Every read of a run, its first `/tip` to its last, goes to the backend
that was active when the run began, so a sync pass that switches backends meanwhile cannot mix two nodes in one
comparison (`test/key-check-backend.test.ts`). Every node read has a timeout of what is left of `CSD_KEY_CHECK_BUDGET_MS` less a
reserve (2 s, or a quarter of the budget) for that last `/tip`, and the loop over addresses stops once the budget is
spent; a read whose timeout the budget set (less than the read's own, 5 s for `/tip` and `/rules`, `CSD_RPC_TIMEOUT`
for `/key`) and that times out, also while the body of a 503 is read, ends the loop
with what was compared (`budget_spent`), decided from that timeout and not from the clock after it, which a timer can
leave a hair before the deadline. A busy answer to `/key` ends the loop with what was compared too, and is never a
disagreement; busy at `/tip` or `/rules`, or before any address was compared, the run is skipped with the reason
"answered busy ...: asked again at the next run". A run that compared no
address is reported as nothing compared and leaves the last comparison. The sync loop starts a run when one is due
and none runs (`startKeyCheckWhenDue`) and does not wait on it, so a slow store read or node read of the check holds
no sync pass (`test/key-check-budget.test.ts`). An answer that names its tip (upstream's node since `aefb6dc`, which answers from settled state) is compared at that
tip: it must be the index's, and the first answer that names another ends the loop with what was compared, since the
node's tip has moved on; a binding above that tip is a disagreement, a node at odds with itself. An answer that names
no tip is compared only when the node's `/tip` before and after the run equals the index's, and a binding it shows
above the tip is in a block the node has not settled and is not compared. It compares nothing when: the tips differ
before, or after a run with an answer that names no tip; `/rules` is a 404 or names no `switch_on_height`, or names
another than H; a `/key` answer is a 404 or names no `key_records_from` (a node release without key state, which is
not a source); `key_records_from` differs from K; the first answer names a tip other than the index's; or the node
does not answer. Each disagreement is counted (`disagreement_count`); the first `KEY_CHECK_LIST_MAX` (10),
as `{ address, index, node }`, are logged and listed in `/health` `keyCheck.compared` (`/health` is public), and a
summary line names the count when there are more. A later run that compares nothing leaves the last comparison in
place; the indexer never stops on it, so a disagreement is the watchdog's to read. The node keeps no earlier
commitments, so the list stays the indexer's alone
(`test/key-check.test.ts`).

sqlite dbTx isolation. BEGIN..COMMIT atomicity against HTTP readers holds only because every await inside a dbTx
callback is a store call (a microtask), so the event loop never runs a reader between BEGIN and COMMIT on the shared
connection (`test/dbtx-isolation.test.ts`). node:sqlite has no `.transaction()` helper; `Store.tx` runs BEGIN and
COMMIT by hand.

## 6. Tests

- `npm test` globs `test/*.test.ts`. Suites include indexer (reorg unwind and replay, incident regression),
  checkpoint-floor, rpc-failover, dbtx-isolation, analytics, analytics-lockstep (pins the codec's emission values, so a
  bad codec bump fails loudly here), analytics-memo, analytics-payouts, author-hold, decode, health, key-map, key-map-vectors,
  key-check, miner-column, pagination, reorg-e2e and stream. The random walks of `test/address-totals.test.ts` and `test/coinbase-totals.test.ts` write hostile
  shapes; `test/_held.ts` drops a transaction `writeBlock` holds and checks that the refused write changed no row.
  A test opens the API and `mockNode` through `test/_server.ts` `listenLocal` (127.0.0.1, a free port,
  `keepAliveTimeout` 0): after a long synchronous stretch on a loaded host a client otherwise reuses a kept socket the
  server is closing and fails with ECONNRESET.
- `test/explorer-browser.test.ts` runs the explorer in Chromium as the front door serves it (nonce CSP, every read
  stubbed, `/api/market` fresh, stale and 503). playwright-core is an exact-pinned devDependency; CI's sqlite job
  installs the headless shell it names (`npx playwright-core install --with-deps chromium-headless-shell`) and sets
  `EXPLORER_BROWSER_REQUIRED=1`, so a missing browser fails the run instead of skipping it. Cairn's chart module is
  replaced by `test/fixtures/chart-stub.js`, which implements only the exports the page calls, and cairn's shell by
  `test/fixtures/ui/` (served, or all absent as on a direct hit), so the tests check the page's wiring and no test
  reads cairn's tree; the module's rendering is tested in cairn. Run it alone with
  `npx tsx --test test/explorer-browser.test.ts`: the pinned playwright-core uses its own revision of
  `chromium_headless_shell` under `~/.cache/ms-playwright/` (the revision is in
  `node_modules/playwright-core/browsers.json`), and `PLAYWRIGHT_CHROMIUM` names another build. On a shared host,
  `playwright-core install` without `--no-remove` deletes the other cached browser builds.
- K and H in a test: `test/_key-rules.ts` `useKeyRules(k, h)` sets `CFG.keyRules`, which every route and the key check
  read per call, to the pair after `keyRulesFrom`'s check against a codec that names neither (it returns what puts the
  pair before back, for a call inside a test), so a test means the same
  heights whatever the installed csd-codec names; a test of the address routes' Esplora shape states H unnamed. The
  settings are not a way in for tests: one that differs from a height the codec names stops the start.
- The named run, `npm run test:named` (`scripts/named-run.mjs`): every process of `npm test` loads
  `scripts/named-codec.mjs` through `NODE_OPTIONS`, which reads the installed csd-codec's ESM build with
  `var PQ_HEIGHT = ...;` and `var KEY_RECORDS_FROM = ...;` set to H and K (default 176,000 and 175,000, `--h` and `--k`
  to change them; any value the line holds, `null`, digits or esbuild's `176e3`, and the run stops unless each line
  occurs once) and puts the CJS build, named the same way, in the require cache; node_modules stay as installed. It
  first checks that a process reads the named pair from both builds, and exits 0 only when the runner ended by itself
  with status 1 and its reporter's list holds one failure, `test/config-key-rules.test.ts` "the pinned csd-codec names
  the K and H of the node's release" (K 165,000 and H 168,000; the test heights differ). The list holds every failed test and every file or suite
  that failed on its own (a throwing hook or body); a suite that failed only through a test in it is left out. CI's sqlite job runs it after `npm test`. `test/named-run.test.ts`.
- CI (`.github/workflows/ci.yml`): a sqlite job and a postgres job against a postgres:16 service run the whole suite,
  plus the exact-pin step and a `secrets` job (the gitleaks release binary, sha256-checked, over the full history of
  every branch with `.gitleaks.toml`). `test/ci-workflow.test.ts` pins the workflow's shape.
- Live gates, not CI, run via tsx from the repo dir against a live deployment: `test/_live_check.mjs`
  (`test/live-check.test.ts` runs it against a mock), `test/_reconcile.mjs` (per-attester rows sum to node
  aggregates), `test/_browser_verify.mjs`, `test/_backend-diff.mjs` (a sqlite-versus-pg row diff at a finalized
  height) and `test/_backend-bench.mjs`. `npx tsx test/_backend-bench.mjs --feeds --scale <n>` runs only its feed
  section, on a scratch SQLite file, or with `--pg <dsn>` in a scratch schema of a scratch Postgres (never a live
  database: it writes rows), and no live data: n times the given feed row counts in three domains, full walks of
  both feeds in format 1 and 2 per `--domains`, and the plans of each walk's first and last page statement
  (`EXPLAIN (ANALYZE, BUFFERS)` on Postgres). `--index-build` times the feed indexes' builds on the loaded rows and
  a start without and with them; `--diff` runs `test/_feed-diff.ts` over the rows instead of the walks.
