# csd-indexer: a block explorer and data API for Compute Substrate

The Compute Substrate (CSD) node keeps its built-in API deliberately minimal. It can't tell you
"every transaction that touched this address", "who attested to this proposal", or give you a
proof that a transaction is in a block. csd-indexer fills that gap.

It reads the blockchain into a regular database and serves it back as:

- A web block explorer: browse blocks, transactions, addresses, and proposals, with a live feed of
  new blocks. Open it and look around; no account needed.
- A developer data API: address history, balances and unspent coins, per-attester data, and merkle
  inclusion proofs that let a light client (or your browser) prove a transaction is really in the
  chain.

You don't have to take it on faith: a light client checks the merkle proofs against proof-of-work
block headers it verifies itself, and anyone who runs their own indexer against the same node gets
byte-for-byte identical data.

## Run your own

```
npm ci                                            # the committed lockfile, exact versions
CSD_RPC=http://127.0.0.1:8789 npm run run-all     # index the chain + serve the explorer/API
# explorer + API on http://localhost:8793
```

Or with Docker:

```
docker build -t csd-indexer .
docker run -p 8793:8793 -v csd-index:/data -e CSD_RPC=http://host.docker.internal:8789 csd-indexer
```

| Setting | Default | Meaning |
|---|---|---|
| `CSD_RPC` | `http://127.0.0.1:8789` | the CSD node to read from |
| `CSD_INDEX_DB` | `./csd-index.db` | the database file (SQLite; no native build needed) |
| `CSD_INDEX_PG` | *(unset)* | a Postgres URL, set it to use Postgres instead of SQLite (see below) |
| `CSD_INDEX_PG_SCHEMA` | `public` | Postgres schema (namespace) for the tables; its letters, digits and underscores are kept, and a value that keeps none or starts with a digit stops the start |
| `CSD_INDEX_PG_POOL` | `10` | Postgres connection-pool size for the API's reads (the block writer has one more connection of its own) |
| `CSD_INDEX_LISTEN` | `127.0.0.1:8793` | where the explorer + API listen |
| `CSD_INDEX_FROM` | `0` | first block to index |
| `CSD_CONFIRMATIONS_FINAL` | `6` | confirmations at which `/tx/:id/status` says `final` and an event says `confirmed` (a deeper reorg is still followed) |
| `CSD_INDEX_CHECKPOINT_FLOOR` | *(unset)* | the height below which the index is never unwound: the newest SPV checkpoint your clients ship; wins over the file below |
| `CSD_INDEX_CHECKPOINT_FILE` | *(unset)* | a file holding that height as one number (e.g. `/path/to/checkpoint`), read at every start; a file that is missing or holds no positive number logs one warning and leaves the floor at `38142`, the floor when neither is set |
| `CSD_KEY_RECORDS_FROM` | *(unset)* | K, the height key records count from, as the node release that names the fork height gives it; unset, csd-codec's `KEY_RECORDS_FROM` (null in the pinned release: no key record binds) |
| `CSD_PQ_HEIGHT` | *(unset)* | H, the fork height, from which a key record replaces the address's binding and a block reward waits 100 blocks (`waiting` on `/address/:a/utxo` and `/address/:a`); needs K, and K at most H; unset, csd-codec's `PQ_HEIGHT` (null in the pinned release). A value of either that is not a height, one that differs from a height the codec names, or a pair no node release can have, stops the start |
| `CSD_KEY_CHECK_SECS` | `600` | seconds between two comparisons of the key map with the node's `/key` (in `npm run run-all`) |
| `CSD_KEY_CHECK_MAX` | `256` | addresses with a proposal in the key topic one comparison asks the node about at most; a value below 2 takes the default |
| `CSD_KEY_CHECK_BUDGET_MS` | `30000` | milliseconds one comparison may take, the node's answers included; past it the comparison reports what it compared |

It tracks the chain continuously and handles reorgs safely: if the network reorganizes, the
indexer rewinds the affected blocks and replays the correct ones, so the data always matches the
real chain.

### SQLite or Postgres?

SQLite (the default) needs zero setup and is perfect for one operator, CI, or re-running the
index to audit determinism. Its limit is concurrency: `node:sqlite` is synchronous, so every
query blocks the event loop and concurrent API readers serialize behind each other (and behind
the block writer). Fine for tens of users; not for hundreds.

Postgres (the scale path) moves queries onto a connection pool, reads keep flowing while
blocks are written. Cut over by re-indexing from genesis (it's fast; there is deliberately no
sqlite-to-Postgres copy tool, because a fresh replay is the integrity check):

```
createdb csd_index
CSD_INDEX_PG=postgres://user:pass@127.0.0.1:5432/csd_index npx tsx src/cli.ts index   # backfill
CSD_INDEX_PG=postgres://user:pass@127.0.0.1:5432/csd_index npm run run-all            # serve
```

Postgres 14 or later (a statistics object on an expression needs it). The role in the URL need not be a superuser:
a role that owns the database is enough (the CI job runs the suite as one), because a start creates the schema, its
tables, indexes and statistics object and analyzes `outputs`, which takes the owner's rights.

Both backends produce identical API responses, the test suite runs against each, and a
from-genesis reindex of mainnet matches row-for-row across backends.

## The API

A path or query parameter that does not percent-decode, or that holds U+0000 (`%00`), answers 400
`{"error":"bad request"}` on every route.

Standard explorer endpoints (the widely used Esplora shape, so existing tools work):
- `GET /blocks/tip/height` (503 while the index is empty), `/blocks/tip/hash`, `/blocks/recent`
- `GET /block/:hash[/txids|/txs]`, `/block-height/:h`
- `GET /tx/:id[/status]`: `final` is true at `CSD_CONFIRMATIONS_FINAL` (6) confirmations or more; the indexer still
  follows a deeper reorg, so it is a depth, not a guarantee. A transaction row's `signer` is its author, the owner of
  the coin its input 0 spends, whatever the signature area's form (the same address is a proposal's `proposer` and an
  attestation's `attester`); a coinbase row's `miner` is the address its output 0 pays, its `signer` repeats it, and
  `miner` is null on every other row
- `GET /address/:a` (its `chain_stats` also carry `utxo_count`, the number of unspent outputs; read from one row the
  block writer keeps per address, so its cost does not grow with the address's outputs), `/address/:a/txs`,
  `/address/:a/txs/chain/:last_seen_txid` (the next page), `/address/:a/utxo`: at most 1,000 unspent outputs in
  (block height, txid, vout) order; pass `after=<block_height>:<txid>:<vout>` of the last row for the next page, and
  a page shorter than 1,000 is the last (a malformed `after` is 400). A client that reads only the first answer gets
  the first 1,000. The pages are not a snapshot: between calls a new block or a reorg can add, spend or remove rows
  below or above the cursor. With `CSD_PQ_HEIGHT` set, each row also carries `waiting`, true for a block reward the
  next block cannot spend (from that height a reward is spendable 100 blocks after its block, judged by the height of
  the next block, rewards mined before it included), and `chain_stats` carry `waiting`, the part of the balance in
  such rewards; unset, neither field is there.
- `GET /address/:a/coinbase`: lifetime count and sum of the coinbase outputs paying the address on the indexed
  chain, with `indexed_height`; 400 on a malformed address, 503 on an empty index.

The extras:
- `GET /tx/:id/merkle-proof`: a proof you can fold yourself to confirm the transaction is in its
  block (this is what light clients and the in-browser verifier use).
- `GET /proposal/:id` and `/proposal/:id/attestations`: a proposal and the individual attestations
  behind it (the node only gives totals), paginated with `limit`, `after_height` and `after_txid`.
- `GET /domains`, `/domain/:d/proposals`: browse posts by category.
- `GET /blocks/at-or-after/:time`: the lowest-height block whose time (unix seconds) is at or after
  `time`, as `{ height, hash, time, tip_height }`, or 404 when there is none. Block times are not
  monotonic, so this is not the block after the last one at or before `time`. The indexer indexes to
  the tip: a caller that wants the block buried N deep checks `height <= tip_height - N`.
- `GET /proposals` and `GET /attestations`: every proposal or attestation in chain order (height,
  then position in the block), each row with its `pos`; `domain=` keeps the proposals of one domain
  and the attestations of that domain's proposals. Answers `{ at, rows, next }`, at most `limit`
  rows (default and cap 1000), only rows at or below the snapshot block `at`. Pass `at=<height>` (or
  nothing, for the tip) on the first page, then `at=<height>:<hash>` from the answer and `after=` set
  to `next` until `next` is null. A reorg above the snapshot leaves the walk unchanged; one at or
  below it makes the next page answer 409, and the walk starts again. A malformed `at` or `after` is
  400, a position above 2^31 - 1 included (a block holds at most 2,000 transactions), and so is
  `after` without `at=<height>:<hash>` (a height-only snapshot cannot detect a reorg); an empty index
  is 503.
  - Without `format`, or with `format=1`, a proposal row is `{ txid, domain, payload_hash, uri, expires_epoch,
    proposer, fee, height, time, pos }` and an attestation row `{ txid, proposal_id, attester, score, confidence,
    fee, height, time, pos }`. Any other `format` is 400.
  - With `format=2` the answer is `{ format: 2, at, rows, next }` and each row also carries `outputs`: its
    transaction's outputs in output order, `[{ addr, value }]`, one entry per output (two outputs to one address are
    two entries; a transaction without outputs has `[]`). `addr` is the address as `/tx/:id` gives it (`0x` and 40
    lowercase hex), or null for an output whose script is no address; `value` is in base units. The rows and their
    outputs are one read of the chain the snapshot `at` names, so a walk under one `at=<height>:<hash>` gets the
    outputs of the same transactions as its rows, and `limit` counts rows (a row's outputs are never split across
    pages).
  - Integers in either format, `value` included, are a JSON number up to 2^53 - 1 and a decimal string above it.
    An `expires_epoch` above 2^53 - 1 is stored as 2^53 and travels as the string `"9007199254740992"` in both
    formats.
- `GET /key/:a`: the address's binding in the shape of the node's `/key` (`ok`, `address`, `tip`, `tip_height`,
  `key_records_from`, `key: { commitment, txid, height }` or null), with `pq_height`; `records`, the key records the
  address authored in chain order, `[{ commitment, txid, height, pos, binds, locktime }]`, at most the first 1,000,
  where `locktime` is the record's transaction locktime as stored (K for every listed record; the field is null only
  for a row whose locktime the indexer has not stored, which it does not list);
  `records_total`, how many it authored; `records_cut`, true when `records` stops before the last; and
  `records_unreadable`, how many of the address's rows in the topic could not be read as a key record (a
  `payload_hash` that is not 32 bytes, which a node never writes), each left out. `key` is folded from every readable
  record, listed or not. A row in the topic whose transaction locktime the indexer has not stored (one an older
  release wrote, until the fill reads it from the node) at or above K may be a record that binds: the address's
  records are then all counted in `records_unreadable` and left out, and `key` is null. A key record is a proposal in
  the domain `csd.key` whose text is exactly `slh-dsa-sha2-128s`, whose expiry fits 32 bits and whose transaction
  carries K in its locktime (with K unset there is none); a proposal of that shape with another locktime is no key
  record, binds nothing and is not listed; `binds` says whether it
  set the binding under `CSD_KEY_RECORDS_FROM` and `CSD_PQ_HEIGHT`: from K the first record binds, a later one before
  H changes nothing, and from H each record replaces the binding; a record below K, or any record while K is unset,
  binds nothing. A record that blocks hold twice (it spent a coinbase output that a repeated coinbase made again) is
  listed at each place and counts at its first only, as at the node. The commitments the address has had are the records with
  `binds`; when `records_cut` is true the list is not all of them. There is no `pending`: the indexer sees no pool. A
  malformed address is 400, an empty index 503.
- `GET /exposure`: coins in base units, and how many addresses hold them, at addresses that have spent a coin (their
  public key is on chain: `key_shown`) and at addresses that hold coins and never spent (`key_not_shown`), and every
  bound address with what it holds (`bound`), at `height`, with `key_records_from`, `pq_height` and
  `records_unreadable` (rows of the topic left out, as on `/key/:a`). An empty index is 503.
- `GET /address/:a/reputation`: aggregates over the address's newest 200 attestations; past that the
  answer says `truncated: true` and names the window.
- `GET /miners/coinbase?limit=N`: the same totals for every address, most outputs first (limit 1 to 1000,
  default 1000).
- `GET /analytics/miners?window=`, `/analytics/richlist?limit=`, `/analytics/supply`,
  `/analytics/series?window=&points=`: miner shares and hashrate, the largest holders, supply and
  emission, and time series.
  `/analytics/series` gives points of network hashrate, difficulty and block interval, each over its bucket of
  blocks. On `1d`, `7d` and `30d` the window is split into `points` equal buckets (1 to 200, default 56). On `all`
  the buckets are fixed steps of 720 blocks (one day at the 120 s target) counted back from the tip, the oldest
  possibly shorter, and `points` is ignored; its last point is the rate over the last 720 blocks, the
  `network_hashrate` of `/analytics/miners?window=1d`.
  `/analytics/supply` gives each supply figure in base units as a decimal string: `emitted_supply`
  (coinbase outputs less fees), `burned_supply` (the unspent balance of the zero address
  `0x0000000000000000000000000000000000000000`, which the genesis coinbase pays and nobody holds a
  key for), `total_supply` (emitted less burned) and `circulating_supply` (equal to the total: CSD
  launched by proof of work with no premine and no team, locked or reserve wallets).
- `GET /analytics/supply/total` and `/analytics/supply/circulating`: only that figure in whole CSD,
  as `text/plain` (for example `6553149.49800771`, or `6553150` when whole), exact to the base unit,
  for listing sites such as CoinMarketCap. An empty index answers 503 and an error 500, never a
  number.
- `GET /analytics/payouts?addrs=&window=`: what each of 1 to 16 addresses (comma-separated, in any case) paid to
  other addresses in the window (`1d`, `7d`, `30d` or `all`, as on `/analytics/miners`; `1d` when absent). A pool
  shows on the chain as one coinbase address that spends its rewards to many addresses, a solo miner as one that
  spends to itself or to one address. `payers` holds one entry per address, lowercase and sorted: `payout_txs`
  (its transactions in the window, coinbases aside, that pay at least one output to another address), `payees`
  (the distinct other addresses), `paid` (the base units paid to them, as a decimal string; change back to the
  address is not counted), `top` (up to 10 payees by value, each `{ addr, value, txs }`) and `first_height` and
  `last_height` of those transactions. An address that paid nothing has zeros, an empty `top` and null heights.
  The answer also names `window`, `from_height` (the window holds the heights above it) and `to_height`. A list
  that is not 1 to 16 addresses answers 400 `{ ok: false, error }`.
- `GET /health`: version, backend, indexed height, the indexed tip (`tip_height`, `tip_hash`, `chainwork`, from the
  node's blocks), `node_tip_height` (the node's tip at this process's last sync pass; null in a process that runs no
  sync loop, such as `npm run serve`), `authorHold` (`{ height, txid, reason }` of the block this process's last sync
  pass did not write because one of its non-coinbase transactions names no author: it has no input, its input 0 is a
  coinbase input, or the coin input 0 spends is not in the index or pays no address; null otherwise and in a process
  that runs no sync loop), and `stale`; `build`
  (`commit`, the first 7 characters of the checkout's HEAD this process loaded, or `unknown`, and `startedAt` in
  milliseconds), read once at start, so a pull without a restart shows as a mismatch with the tree; and
  `checkpoint_floor`, the height below which this process does not unwind; `key_records_from` and `pq_height`, the K
  and H the key map applies (null while unset); `key_locktime_unknown`, how many rows of the key topic have no
  stored locktime after this process's last fill pass (null before one, and in a process that runs no sync loop); and
  `keyCheck`, the last comparison of the key map with the node's
  `/key` (null before one, and in a process that runs no sync loop): `ran_at`, `skipped` (why the last run compared
  nothing, or null) and `compared` (`at_height`, `at_hash`, `checked`, `disagreement_count`, `disagreements`, the
  first 10 as `[{ address, index, node }]`, `authors_total` (addresses that authored a proposal in the key topic, a key record or not), `selected` (addresses the
  run chose), `budget_spent` (the run stopped at `CSD_KEY_CHECK_BUDGET_MS`), `records_unreadable` (rows of the chosen
  addresses left out) and `ran_at`, of the last run that compared; a later run that compares nothing, the budget
  spent before the first answer included, leaves it in place).
  The tip fields come from the node and are not proof-of-work checked by the indexer: use them as a
  liveness hint, not to pick a fork.

Live updates:
- Server-sent events: `GET /stream/all` (every event), `/stream/blocks`, `/stream/domain/:d`.
- WebSocket `/ws`: send `{"track-all": true}`, or `{"track-domain": [...]}`, `{"track-address": [...]}`,
  `{"track-proposal": id}`. Over the WebSocket, block events go only to track-all clients; `track-domain` delivers that
  domain's proposals, `track-proposal` the attestations on that proposal and `track-address` the attestations that
  address made (not its payments); every client gets reorg events. Each subscribe is
  acknowledged with what the socket now tracks; a frame that is not a JSON object is ignored, a field that is not
  the documented array adds nothing, a key longer than any the chain carries (a domain over 128 UTF-8 bytes, an
  address over 42 characters, a proposal id over 66) adds nothing, and a frame over 64 KiB or one that is not valid
  WebSocket closes that socket (1009, 1007). A client of the WebSocket or of an SSE stream that stops reading is dropped
  once more than 4 MiB (the default) is queued for it. A WebSocket ping is answered with a pong carrying its payload
  when nothing is queued for that socket; a client still receiving a large ack can miss one, so a keepalive should
  tolerate a missed pong.
- The streams are a hint, not a record: events carry no id, a reconnect replays nothing, a block written while no
  one listened (or before a restart) sends nothing later, and a block written more than `CSD_CONFIRMATIONS_FINAL` + 5
  below the node's tip (a catch-up) sends none. The complete read is the chain-order feeds (`/proposals`,
  `/attestations`) from a cursor.

## The explorer

A single-file page (no build step) with a live block feed, and pages for blocks,
transactions, addresses, proposals, and categories. On a transaction page it folds the merkle
proof in your browser and checks that it matches the merkle root of the block header the same
indexer reports: a consistency check, not a proof-of-work check (for that, use the L0 light client).
On a proposal page served through the front door it fetches the content from the front door's
`/content` and hashes it in your browser, calling it verified only when that hash matches the
on-chain payload hash.
Through the front door a CairnX record, a fill or a cancel among them, reads by the CairnX resolver's verdict:
the chain mines a paid fill whose delivery CairnX refuses, and the explorer shows that one as having no effect.
A record names its effect ("Minted", "Finalized name", "Bought") only when the resolver applied it; a standalone page, or
one whose verdict read failed, words it as the request it is ("Mint request for", "Fill request on"), and the page says
in one line that the verdicts could not be checked.
When the indexer is behind the node, its newest block is old, or it does not answer, a badge beside the search says
which. A record the indexer does not hold reads "Nothing found"; a read that fails, the front door's rate limit
included, reads as a failure, with a way to try again. The same holds for what the page asks the resolver: a name reads "Not registered" only when the resolver says
nobody holds it, and a token "No token with that ticker" only when the resolver has none; when the resolver does not
answer the page says it could not check, never that a name is free. A search that is no block, transaction, address
or name opens a category only when this indexer holds one by that name, and otherwise says that nothing matches.
The home shows how many coins sit at addresses that have shown their public key by spending, at addresses that never
spent, and at bound addresses (`/exposure`); an address page says whether the address has shown its public key and
whether it is bound (`/key/:a`) and to which keys it was bound before, and, until a release names the height from which
key records count, that none counts yet.

Served through the cairn front door (https://cairn-substrate.com/explorer) it also shows the CSD price in USD
with the venue and time beside every figure, and charts of the emission schedule, the CSD/USD price, the network
hashrate and recent block times, drawn by the front door's chart module, a registered name's identity avatar, and a
token's listing badge from the front door's list of the tokens Cairn lists (a display convenience, not a consensus
claim). A standalone instance shows the same chain figures without the USD figures, charts, avatars and badges.

## Honest limits

The indexer is a convenient view of the chain, not an authority. Inclusion proofs are trustless
when a light client checks them against proof-of-work headers it verified itself; the explorer only
checks them against the indexer's own headers. The derived data (per-attester
breakdowns, rankings, address history) is reproducible rather than signed: the way you audit it
is to run your own indexer and confirm you get the same numbers.

The indexer reads blocks from one node at a time, and trusts the nodes it is configured with (`CSD_RPC`,
`CSD_RPC_BACKENDS`). It checks the tip header of a backend that claims more work or height than the primary (its
proof of work, and that its difficulty is plausible against the stored chain), and nothing more; with the primary
down, the reachable backend with the least chainwork takes the primary's place and is not checked. Two things a
configured node could do by answering falsely are therefore open, and accepted, because each backend is meant to be
one of the operator's own nodes on the same host, where whoever controls one node's process can also stop or rewrite
the primary:

- A backend can win the switch by serving a real header at a higher height than it holds and claiming a large
  chainwork for it. It then becomes the node the index reads from.
- The blocks the active backend serves are not checked against their headers, and the chainwork it reports is
  stored. An invented figure makes the honest nodes look lighter than the index, so the regression guard holds each
  later pass while they present less work than that figure; the repair is a re-index from empty, which also
  replaces the bodies that backend served.

Run only nodes you control as backends.

A proposal's `domain` and `uri` are the node's text with one change, on both backends: each U+0000 is stored and
served as U+0001. JSON refuses both characters unescaped, so a uri is JSON here exactly when it is JSON on the chain;
a consumer that compares a row with
the node's bytes applies the same replacement first, and a `domain` or `uri` that holds U+0001 here may hold U+0000
on the chain, so a hash over the text is checked against the node's bytes. A transaction id that two blocks hold is
one transaction here, placed at its first occurrence (the lower height and its position in that block) in every
route, the proposal and attestation feeds and the event stream included; the later block adds no event. Both blocks
list it (`/block/:hash/txids`, and `/block/:hash/txs`, where its row is the transaction's one row and so carries the
first block's height and position), so the merkle proof of any transaction folds to the header root of its block. Its
outputs keep their first state: an output a later occurrence creates again is counted once in balances, the unspent
list and the coinbase totals, and keeps its first spender. With `CSD_INDEX_FROM` above 0 the indexer holds nothing
below that height, so first means first at or above it. SQLite serves tens of readers, not
hundreds (see SQLite or Postgres above). `/analytics/miners` credits a block to the address its coinbase's first
output pays, which the miner chooses: the shares are a display figure, not proof of who mined. `/analytics/payouts`
counts addresses, not people: a transaction counts for the owner of its first input only, one member can be paid at
many addresses, and an exchange's withdrawals look like a pool's payouts, so the figures suggest a pool and prove
none. A record's author is
read from the indexer's own outputs, so with `CSD_INDEX_FROM` above 0 any coin the index does not hold gives a record
no author (it cannot tell a coin below its start from a missing one); from 0 such a record holds the index. A key
record with no author binds nobody in `/key`.

The key map (`/key/:a`) is the indexer's own reading of the key records, by the rule csd-light applies, from the
proposals it stored: it checks no signature and takes the author from the coin, as for any record, because the node
it reads from checked the block. It compares itself with the node's `/key` every `CSD_KEY_CHECK_SECS`: up to
`CSD_KEY_CHECK_MAX` addresses with a proposal in the key topic (half with the newest record, half a slice of the rest in address
order that starts at a random address and moves on each run by the addresses the node answered, so every address is
reached in turn, also when each run is cut short) and 16 addresses with none drawn at random, within
`CSD_KEY_CHECK_BUDGET_MS`, in the background of the sync loop, only against a node whose `/rules` names `switch_on_height` equal to
`CSD_PQ_HEIGHT` and whose `/key` names `key_records_from` equal to `CSD_KEY_RECORDS_FROM` (a node release without key
state answers 404 and is not a source). An answer that names its tip is compared at that tip, which must be the
index's; a run the node's tip leaves keeps what it compared. An answer that names no tip is compared only while the
node's tip before and after the run equals the index's, and a record it shows above that tip is not compared. A node
that answers busy (503) is asked again at the next run, and a busy block read ends the sync pass until the next poll.
A difference is logged and listed in `/health`; the indexer goes on. The node keeps
no list of earlier commitments, so `records` is compared with nothing. A txid or an attestation's `proposal_id` the node writes in
upper case is stored and served in lowercase. MIT licensed.
