# Changelog

## 0.3.27

Operator: a checkout and a restart; the dependencies are those of 0.3.26, no schema change, nothing to migrate. The
explorer page changes at the checkout. Rollback is a checkout of the release before.

- `GET /domains` lists the 500 domains with the most proposals; it listed every domain, and a domain costs one
  transaction's fee. An index with 500 domains or fewer answers as before. `/domain/:d/proposals` and the feeds read
  any domain by its name, as before.
- Explorer: the search opens a domain when the indexer holds a proposal in it, whether or not `/domains` lists it.
- Explorer: a bound address and the census of bound addresses read "Upgraded (bound)". Once the index has reached the
  fork height the census says since which block only its bound key can spend from a bound address, where it still
  called the upgrade planned.
- `test/wallet-contract.test.ts` pins what the wallet reads from `/proposals`, `/key/:a` and `/address/:a`: the
  fields, their types and order, the cursor, the 409 after a replaced block, the marks of a cut list and of an
  unreadable record, an empty list and an unknown address. A change of these needs a wallet release first.

## 0.3.26

Operator: the server's packages move, so `npm ci` in the live tree and a restart through `restart-logged.sh`, in the
deploy round before H. No schema change, nothing to migrate. `CSD_KEY_RECORDS_FROM` and `CSD_PQ_HEIGHT` are 165000
and 168000 or unset: a setting that differs from a height the pinned csd-codec names stops the start.

- Pins `@inversealtruism/csd-codec` 0.1.24, which names K 165,000 and H 168,000, with csd-crypto 0.1.27 and
  csd-light 0.1.35. The key map counts key records from K, and the address routes add `waiting` to `chain_stats`
  and to each UTXO row, as they do with `CSD_PQ_HEIGHT` set.
- The codec's pin in `test/config-key-rules.test.ts` names K 165,000 and H 168,000, and `scripts/named-run.mjs`
  expects that pin as its one red, since its test heights differ.

## 0.3.25

Operator: tests and a test script only; no code under `src/` changed, no schema change, nothing to migrate. Every
answer and stored row is as in 0.3.24. Rollback is a checkout of the release before.

- Every test states the K and H it means: `test/_key-rules.ts` `useKeyRules` sets `CFG.keyRules` to the test's pair
  through config's own check, where the key map's tests set `CSD_KEY_RECORDS_FROM` and `CSD_PQ_HEIGHT`, which stop
  the start once they differ from a height the pinned csd-codec names. The tests of the address routes' Esplora shape
  state H unnamed. A setting that differs from a named codec height still stops the start.
- `npm run test:named` (`scripts/named-run.mjs`): the suite with the installed csd-codec naming H 176,000 and K
  175,000 in every process it starts, whatever value the codec's lines hold, node_modules left as installed. It fails
  on any red but the one test that pins the codec's K and H as null, which the release that names them changes; CI's
  sqlite job runs it. It passes only when the test runner started, was not killed, exited with status 1 and wrote
  its list of failures; a suite's own failure counts as red. `test/named-run.test.ts`.
- `test/config-key-rules.test.ts`: the pin that the codec names neither K nor H is its own test.

## 0.3.24

Operator: a schema change that applies itself. The first start adds the column `proposals.locktime` (an `ALTER TABLE
... ADD COLUMN`, no default, so no row is rewritten) and leaves every existing row's value unknown; nothing fills it.
Such rows lie below K, where no record counts whatever its locktime. An index upgraded from a release before 0.3.24
after K is named reindexes from empty. `npm ci` is needed: the dependencies moved. Every other answer is as in 0.3.23.
Rollback is a checkout of the release before: it keeps the column, its `/proposal/:id` and `/domain/:d/proposals` then
carry a `locktime` field (they select every column), and the rows it writes have an unknown locktime.

- Each proposal's transaction locktime (a u32) is stored. A locktime the node gives that is not a u32 is stored as
  unknown.
- The key map reads with csd-light 0.1.34's rule: a key record counts only when its transaction carries K, the height
  key records count from, in its locktime. A proposal of a key record's shape with another locktime binds nobody at
  any height and is not listed on `/key/:a`; with K unset no proposal is a key record. The map folds each key topic
  row with its own locktime, where it used 0 for every row. A key topic row whose locktime is unknown, at or above K,
  may be the record that binds its author, whatever its payload reads as: the address's records are then counted in
  `records_unreadable` on `/key/:a` and `/exposure`, and its `key` is null. Below K no record counts whatever its
  locktime.
- `GET /key/:a`: each entry of `records` gains `locktime`, the record's transaction locktime as stored, which is K for
  every listed record. Every other field is unchanged.
- Dependencies, exact: csd-codec 0.1.23, csd-crypto 0.1.26, csd-light 0.1.34 (with csd-client 0.1.27 under it), and
  csd-vectors 0.1.20 for the tests.
- `GET /proposal/:id`, `GET /domain/:d/proposals` and the `/proposals` feed answer the fields they answered before and
  no locktime.
- Two starts over a database without the column both complete on Postgres.
- `keyCheck.compared.authors_total` is documented as the addresses that
  authored a proposal in the key topic, a key record or not, which is what it counts.
- `test/proposal-locktime.test.ts`, `test/pg-add-column.test.ts`.

## 0.3.23

Operator: a code change only; no schema change, nothing to migrate. Every other answer and stored row is as in 0.3.22.
Rollback is a checkout of the release before.

- `GET /analytics/series?window=all`: the points are now daily. Each bucket ends at the tip, then 720 blocks (one day
  at the 120 s target) further back each time; the oldest bucket starts at the chain's first indexed block and may be
  shorter. The last point is the hashrate over the last 720 blocks, the same figure as `network_hashrate` on
  `/analytics/miners?window=1d`. The `points` argument is ignored on `all`. Before, `all` was split into `points`
  equal buckets, so each point averaged a longer stretch as the chain grew and the last one lagged the current rate.
- `1d`, `7d` and `30d` are unchanged: `points` equal buckets, 1 to 200, default 56.
- The `all` answer reads one block row per day of chain by primary key, 226 at height 161,596 for a chain indexed from
  height 0. `test/analytics-series.test.ts`.

## 0.3.22

Operator: one new read route; no new table, index or column, nothing to migrate. Every other answer and stored row is
as in 0.3.21.
Rollback is a checkout of the release before.

- `GET /analytics/payouts?addrs=&window=`: what each of 1 to 16 addresses paid to other addresses in the window (`1d`,
  `7d`, `30d` or `all`, as on `/analytics/miners`). A pool shows on the chain as one coinbase address that spends its
  rewards to many addresses, a solo miner as one that spends to itself or to one address; `/analytics/miners` lists
  each as one miner. Per address: `payout_txs`, `payees`, `paid` (base units, a decimal string), `top` (up to 10 payees
  by value) and `first_height` and `last_height`; an address that paid nothing has zeros, an empty `top` and null
  heights. Its coinbases and the change back to it are not counted. A list that is not 1 to 16 addresses answers 400.
- The route reads `txs` and `outputs` rows the index already holds, two statements an address inside one snapshot.
  Its memo holds 256 addresses' answers of the tip, the least recently read dropped first, since no fixed set bounds
  the addresses a caller names. On an address with 100,000 payout transactions of 20 payees each, the first read at a
  tip took from about 0.08 s (`1d`) to 4.7 s (`all`) on SQLite and from 0.15 s to 6.3 s on Postgres 16; a repeated
  read is a memo hit.
- The sums are exact past 2^63 on both backends: each is two sums joined, as `address_totals` holds its own.
  `test/analytics-payouts.test.ts`.

## 0.3.21

Operator: the explorer page only; no `src/` change, nothing to migrate. `public/explorer.html` is read per request, so
it is live at the pull. Through the front door the two new reads need cairn's `/explorer/api` proxy to pass on `/key/`
and `/exposure`; until it does, both say they could not check.
Rollback is a checkout of the release before.

- The home shows the census of `/exposure` in a Public keys panel after the CSD section: the coins at addresses that
  have spent, that never spent and that are bound, with their address counts; a note says that bound addresses are
  part of Key shown, what the fork height is, whether key records count yet, and how many key records could not be
  read, if any.
- An address page says whether the address has shown its public key (it has spent a coin) and its binding from
  `/key/:a`: bound, with the commitment, the record's transaction and block, and the keys it had before, newest
  first; not bound, with the key records it has and that none counts. A failed read, or an answer of another shape,
  says it could not check.

## 0.3.20

Operator: nothing to migrate, no new table, index or column. With `CSD_KEY_RECORDS_FROM` unset no key record binds,
as before, and every other answer and stored row is as in 0.3.19.
Rollback is a checkout of the release before; it reads nothing this version writes.

- Pins `@inversealtruism/csd-codec` 0.1.22, `csd-crypto` 0.1.25, `csd-light` 0.1.31 and, for the tests,
  `csd-vectors` 0.1.19.
- The key map counts a key record at its first place only, as the node does since its first-appearance rule
  (csd-light 0.1.30): a record that blocks hold twice is listed at each place and binds nothing at the second. The
  fold is given each row's txid, since the index keeps a record's payload and not its bytes.
- `/key/:a`, `/exposure` and the key check fold each address's records in one call, so the cost grows with an
  address's record count, not its square: 10,000 records of one address took about 12 s and now take well under a
  second. Their answers are unchanged. Rows of one address out of chain order (an unsorted call or a damaged table)
  refuse its fold as a whole: its records are counted in `records_unreadable` and its key is unknown, never a 500.
- `CSD_KEY_RECORDS_FROM` and `CSD_PQ_HEIGHT`, when unset, take csd-codec's `KEY_RECORDS_FROM` and `PQ_HEIGHT` (both
  null in 0.1.22, so nothing changes); a setting that differs from a height the codec names stops the start.
- The backend probe of `/tip` that picks the active node waits `CSD_RPC_TIMEOUT` when that is under 5 s, as the
  other `/tip` reads do; it waited 5 s.
- `/tx/:id/status`, `/proposal/:id` and `/proposal/:id/attestations` take an id in upper case as the stored lowercase
  one; they answered 404 or an empty list. `/address/:a/reputation` answers 400 for a string that is not an address,
  as the other address routes do; it answered an empty reputation.
- A `CSD_INDEX_PG_SCHEMA` that keeps no letter, digit or underscore, or keeps one starting with a digit, stops the start
  with a message; it reached Postgres as an empty or invalid schema name.
- The waiting-reward rule takes `COINBASE_MATURITY` (100) from csd-codec in place of its own copy; the value is the
  same.
- A key record row whose txid is not 0x and 64 hex digits is counted in `records_unreadable` and left out, as a row
  with an unreadable payload is.

## 0.3.19

Operator: nothing to migrate, no new table, index or column. `CSD_RPC_TIMEOUT` defaults to 25000 (it was 10000) and
bounds the state reads only; a deployment that sets it keeps its value. With `CSD_PQ_HEIGHT` unset every answer and
every stored row is as in 0.3.18.
Rollback is a checkout of the release before; it reads nothing this version writes.

- A node that answers a block read busy (a 503 with `ok: false` and the code `SCAN_BUSY` or `SCAN_TASK_FAILED`, or no
  code, as upstream's node answers a state read after 20 s of blocks being applied) ends the sync pass at that read;
  the pass reports what it wrote before and the next poll asks again, with one log line per stretch. Before, a busy
  answer was a block the node does not hold, and the tip window's walk asked the busy node for each of its heights in
  the same pass. Any other 503 is still a failed read.
- The node state read timeout (`/block/height`, `/key`) defaults to 25 s, above upstream's 20 s settle wait, so the
  indexer gets a settling node's answer, the block or busy, instead of giving up at 10 s. `/tip` and `/rules`, which
  the node answers at once, wait 5 s, or `CSD_RPC_TIMEOUT` when that is shorter (they waited `CSD_RPC_TIMEOUT`).
- A busy answer to the sync pass's `/tip` ends the pass as busy; before, it failed the pass as "node RPC unreachable".
- A 503 whose body has `"code": null` with `ok: false` is busy, as one with no code; a timeout while a 503's body is
  read is a timeout, so the key check sees its budget end there and keeps what it compared.
- The key check: a busy answer from the node is skipped with "answered busy ...: asked again at the next run", or,
  after some addresses were compared, ends the run with what it compared; it is never a disagreement. An answer that
  names its tip (`tip`, `tip_height`, upstream's node since its settled reads) is compared at that tip, which must be
  the index's: when the node's tip moves on during the run, the run keeps what it compared instead of dropping it,
  and no `/tip` read after the run is needed; a binding such an answer shows above its own tip is a disagreement.
  An answer that names no tip is checked as before (the node's `/tip` before and after the run, no binding above it).
- With `CSD_PQ_HEIGHT` set, `/address/:a/utxo` rows carry `waiting`, true for a block reward the next block cannot
  spend (from H a reward is spendable 100 blocks after its block, judged by the next block's height, rewards mined
  before H included), and `/address/:a` `chain_stats` carry `waiting`, the part of the balance in such rewards. No
  field is removed or changed.

## 0.3.18

Operator: the first start builds one index, `idx_prop_domain_proposer` on `proposals(domain, proposer, height)`, in the
start's DDL transaction on either backend (on Postgres it holds a SHARE lock on `proposals` while it builds, as the
feed indexes do; the table is small). Two new settings, both optional: `CSD_KEY_CHECK_MAX` (256) and
`CSD_KEY_CHECK_BUDGET_MS` (30000); a cap below 2 takes the default. Rollback is a checkout of the release before, which
leaves the index in place and does not read it.

- The key check (`npm run run-all`) is bounded per run and no longer holds the sync loop. It asks the node about at
  most `CSD_KEY_CHECK_MAX` addresses with a key record: half with the newest record, half the next ones in address
  order after where the previous run's answers stopped, from the start again at the end; a process starts that
  cursor at a random address. It asks slice, newest and sample addresses in turn, the list that leads moving on each
  run, so a run cut short still moves on, and every address is reached in turn. A run reads only from the backend
  that was active when it began. It adds 16 addresses with no key record. Every node read has a timeout of
  what is left of `CSD_KEY_CHECK_BUDGET_MS`, and the loop stops at it; a run that reaches the budget reports what it
  compared (`keyCheck.compared.budget_spent`), and one that compared nothing is reported as skipped and leaves the
  last comparison in `/health`. The sync loop starts a run when one is due and does not wait for it. It folds only
  the chosen addresses' records. Before, a run asked about every address with a key record, one after another,
  inside the sync loop, and folded the whole topic first. `keyCheck.compared` adds `authors_total`, `selected` and
  `records_unreadable`.
- The random sample of the check is drawn from addresses with no key record. Before 0.3.18 it could not draw an
  author, because every author was asked about; with the cap, an author the run did not choose would have been
  compared against a binding the run had not folded.
- `GET /key/:a` lists at most the first 1,000 key records of the address and adds `records_total` and `records_cut`
  (true when the list stops before the last record). `key` is still folded from every record. No field is removed or
  changed. One address's records are now a seek on the new index; before, the read walked every row of the topic.
- `/exposure` keeps no record list while it folds the whole topic.
- A key record row whose `payload_hash` is not 32 bytes is counted (`records_unreadable` on `/key/:a`, `/exposure` and
  the check) and left out. Before, one such row made `/key/:a` of its author and `/exposure` answer 500 and every
  check run fail. A node writes a `payload_hash` as 32 bytes; only a backend that writes otherwise can store one.
- A txid the node writes in upper case, an input's txid and an attestation's `proposal_id` are stored in lowercase, so
  one transaction is one row, an attestation is listed under its proposal, and both compare equal to the node's
  lowercase answer.

## 0.3.17

Operator: nothing to migrate; the key map is folded from the stored proposals, so a start adds no table and no
index. With `CSD_KEY_RECORDS_FROM` and `CSD_PQ_HEIGHT` unset (the default, and the setting until the node release
that names the fork height gives K) every key record is listed and none binds. A value of either that is not a
height, or a pair no node release can have (K at 0, H without K, K above H), stops the start with a message naming
both. `npm run run-all` reads the node's `/rules` and asks its `/key` for every address with a key record and 16
others every `CSD_KEY_CHECK_SECS` (600); a node release without key state answers 404 to both, which `/health`
`keyCheck.skipped` names and the log says once. Rollback is a checkout of the release before; it reads nothing this version writes.

- `GET /key/:a`: the address's binding in the node's `/key` shape (`key: { commitment, txid, height }` or null, with
  `tip`, `tip_height` and `key_records_from`), `pq_height`, and every key record the address authored with `binds`.
  The rule is csd-light 0.1.29's `applyKeyRecords`: from K the first record binds, a later one before H changes
  nothing, from H each record replaces the binding; a record below K, or any while K is unset, binds nothing. The
  author is the record's `proposer`; a record with no author (a coin below a nonzero `CSD_INDEX_FROM`) binds nobody.
  A record that blocks hold twice (it spent a coinbase output a repeated coinbase made again; its later place is in
  `tx_repeats`) is listed and counted at each place, as the node applies each occurrence.
- `GET /exposure`: coins and address counts at addresses that have spent (`key_shown`), that hold coins and never
  spent (`key_not_shown`), and at bound addresses (`bound`), memoized per tip.
- `/health`: `key_records_from`, `pq_height` and `keyCheck`, the comparison of the key map with the node's `/key` at
  one tip: `skipped` names why the last run compared nothing; `compared.disagreement_count` counts the addresses
  where the last comparison found the two apart and `compared.disagreements` lists the first 10 as `{ address,
  index, node }`. A disagreement is logged (the first 10, then a count) and never stops the indexer. A node whose
  `/rules` names another `switch_on_height` than `CSD_PQ_HEIGHT`, or none, is not a source.
- Dependencies: csd-codec 0.1.20, csd-crypto 0.1.23, csd-light 0.1.29; csd-vectors 0.1.18 for the tests.

## 0.3.16

Operator: the first start of this version adds the column `txs.miner` and fills it for every stored coinbase row, in
one transaction (on Postgres without the statement timeout, as the rest of a start); every later start fills the
coinbase rows that have none. Watch `/health`'s `authorHold` after the deploy: it is null while every block writes.
Rollback is a checkout of the release before, which ignores the column; the coinbase rows it writes get their miner
at the next start of this version. Once the chain carries records whose signature area the release before cannot
read, a rollback takes a reindex: that release stores such a record with output 0's payee as its author, and no start
of this version repairs a record row (the fill touches coinbase rows only).

- A record's author (`txs.signer`, `proposals.proposer`, `attestations.attester`) is the owner of the coin input 0
  spends, whatever the signature area's form, read from the index's own outputs. Before, it was the hash of the key
  in input 0's signature area when that area held one in the 99-byte form, else the address output 0 pays, which the
  sender chooses. For an ordinary record whose key owns the coin it spends, the author is unchanged.
- A block is not written when any of its non-coinbase transactions names no author: it has no input, its input 0 is
  a coinbase input, or the coin input 0 spends is not in the index or pays no address. The pass stops below it,
  retries at the next poll, and `/health` reports `authorHold: { height, txid, reason }` (null otherwise; it clears
  when a pass writes a block). Before, such a record was written with a smaller fee and output 0's payee as its
  author. With a nonzero start (`CSD_INDEX_FROM`), any coin the index does not hold gives the record no author
  instead of a hold, since the index cannot tell a coin below its start from a missing one.
- The coinbase is no record: its output 0's payee is its miner, in the new `txs.miner` (null on every other row), and
  `/analytics/miners` groups by it. A coinbase row's `signer` repeats the miner for readers that predate the field.
  Before, the miner was the key hash in the coinbase input when the miner's bytes there took the 99-byte form. A start
  sets `miner` and `signer` from output 0 on each coinbase row without a miner.
- The event stream's attestation names the attester the row stores. Before, it was derived again from the signature
  area and read `0x?` when none was found.
- A coinbase input is the exact sentinel (csd-codec's `isCoinbaseInput`: the zero txid and vout 0xffffffff); before,
  any input whose txid was all zeros was skipped.
- The explorer shows a coinbase's miner and any other transaction's writer as "from"; a miner's ledger counts its
  coinbase as received (it read +0 before).

## 0.3.15

Operator: before this release is deployed, an operator whose floor came from the checkpoint file 0.3.14 read sets
`CSD_INDEX_CHECKPOINT_FILE` to that file's path in the service's environment, on every host that runs it; without it
(or `CSD_INDEX_CHECKPOINT_FLOOR`) the floor is now the built-in 38142. 0.3.14 does not read the new variable, so
setting it early changes nothing, and `/health`'s `checkpoint_floor` reads the same before and after the deploy. Then
the deploy is a pull, `npm ci` (the csd-sdk pins move) and a restart. No schema change; rollback is a checkout of
0.3.14 and `npm ci`, with the variable left set.

- The checkpoint floor is `CSD_INDEX_CHECKPOINT_FLOOR` when it is a positive number, else the number in the file
  `CSD_INDEX_CHECKPOINT_FILE` names when that variable is set, read as 0.3.14 read its file (the whole file, trimmed,
  one positive number), else the built-in 38142 (`CHECKPOINT_FLOOR_DEFAULT` in `src/config.ts`). Both variables are
  unset by default. 0.3.14 read a file at an absolute path in the maintainers' private tree whenever the floor
  variable was unset, so the public source named that path and an unset floor differed by host; the repo now names no
  file, and a file is read only when the operator names it, so a checkpoint file the operator keeps still moves the
  floor at the next restart. A named file that is missing, unreadable or holds anything else gives the built-in, as a
  missing file did in 0.3.14, plus one warning line at start naming the path; `/health` then reports 38142. A
  stranger's indexer keeps the floor it had. An empty, zero or negative floor value falls through as before
  (`test/config-knob-positive.test.ts`), and the path check covers `src/config.ts` again.
- Pins: csd-codec 0.1.18 to 0.1.19, csd-crypto 0.1.19 to 0.1.22, csd-light 0.1.24 to 0.1.28 (csd-client 0.1.18 to
  0.1.21 under csd-light). Nothing the indexer runs changes: `src/merkle.ts` builds proofs with `merkleBranch`, which
  is unchanged; csd-crypto's address and signer reads are unchanged; csd-light's route checks are unchanged. csd-codec
  0.1.19's `verifyMerkleProof` also proves the position, and the suite's checks of served proofs now run that check,
  the one the proofs' consumers run. csd-crypto 0.1.22 and csd-light 0.1.28 require csd-codec 0.1.19, so the three
  move together and the lockfile holds one copy of each.

## 0.3.14

Operator: the deploy is a pull, then a restart of `csd-indexer`; no dependency changes (the lockfile's root version
moves to 0.3.14 with `package.json`, so no `npm ci` is needed), and no setting changes. Postgres 14 or later. The role
in `CSD_INDEX_PG` need not be a superuser: one that owns the database is enough, as a start creates the schema, the
tables, indexes and statistics object and analyzes `outputs`. The first start builds `idx_out_addr_unspent` in its
DDL transaction and, on Postgres, creates `st_out_addr_unspent` with a statistics target of 250 and then analyzes
`outputs` once in a transaction of its own; every store call, `/health` included, waits for the start. On a scratch
Postgres 16 with 300,000 outputs and 300,000 history rows, as a non-superuser owner, the DDL with the index build
took 1.8 s and the ANALYZE 2.8 s: the first start took 8.38 s, where 0.3.13 took 3.83 s on the same database and the
next start 3.75 s. On SQLite the first start took 1.02 s (0.3.13: 0.69 s; the next start: 0.63 s). Autovacuum's
later ANALYZE of `outputs` takes as long as the start's (the default target took 1.1 s on that table). The time grows with the outputs table. The block
writer opens one more Postgres connection (`CSD_INDEX_PG_POOL` + 1 in all). Rollback: check out 0.3.13 and restart;
it opens a database 0.3.14 started, writes and reads it, and leaves the index and the statistics object in place
(checked on both backends, on Postgres as a non-superuser owner).
API changes for readers: `/analytics/miners` entries lose `fees_collected` (always 0); `/health` adds
`node_tip_height`; `%00` in a parameter is 400; a merkle proof for a block without a header root is 404.

- README "Honest limits" names what the backend selection does not check: a contender's tip header is checked for
  proof of work and a plausible difficulty, not for where it sits in the contender's chain, nor for the chainwork
  claimed for it, and the bodies and chainwork the active backend serves are trusted. A configured node that answers
  falsely can win the selection that way, and an invented chainwork it reports then holds the index against honest
  nodes. Both are accepted: every configured backend is meant to be one of the operator's own nodes. Which backend
  is selected, and when, is as on 0.3.13 apart from the `/tip` height check below; `test/rpc-route-honest.test.ts`
  runs the honest failovers through `syncOnce` on 160 consecutive mainnet headers from 32796
  (`test/fixtures/header-chain.ts`).
- Postgres: a start as a role that is not a superuser read `pg_statistic_ext_data`, which only a superuser may read,
  and failed with "permission denied", so no route answered; it reads the `pg_stats_ext` view, which shows the owner
  its own rows. The CI Postgres job runs the suite as a non-superuser owner of its database
  (`test/pg-nonsuperuser.test.ts`).
- Postgres: a session that ended while its client was checked out of the pool (a database restart,
  `pg_terminate_backend`) in the writer's transaction, a reader's snapshot or the start emitted an `error` event
  with no listener and ended the process; the call fails and the next ones get new connections. A client whose
  ROLLBACK failed, or that saw such an error, goes back to the pool broken, so pg-pool closes it instead of handing
  the next caller a session inside an aborted transaction (`test/pg-client-loss.test.ts`). The tip pointer is written in the block's transaction, so a restart in the
  middle of a block write leaves the block and the pointer both written or both not.
- Statements the code contradicted, now true: the comments that said blocks deeper than `finalDepth` are never
  touched (a reorg is followed down to the checkpoint floor); ROUTE-1's "finality-gated" anchor (it is the newest
  stored block, at depth 0); the statement cache's "never hit" bound (IN lists and `/analytics/series` vary the SQL);
  the max supply in comments (about 1.05e16 base units, csd-codec's `maxSupplyBase`, not 1e17); "fractional
  degrades to 0" (a fractional number is floored; a non-integer string is 0); "consensus data is not clamped"
  (values and header fields go through `safeValue`); the ease factor's "never touches honest drift" (a long run of
  blocks at LWMA's solve-time clamp reaches it); the Postgres start's "two transactions" (three while the statistics
  object holds no data). README: what `track-address` delivers (the attestations the
  address made), that the streams carry no id or replay and the feeds are the complete read, what `final` in
  `/tx/:id/status` means (a depth; deeper reorgs are followed), and that the miners analytics credit the address a
  coinbase names, which its miner chooses. The hosted resolver's internal name is gone from comments and test names.
  Each skipped test without a reason has one.
- `/health` adds `node_tip_height`, the node's tip at this process's last sync pass (null in a process that runs no
  sync loop). The explorer's "N blocks behind" badge compared `tip_height` with `indexed_height`, both read from the
  index, so it never showed; it now reads `node_tip_height` (`test/explorer-browser.test.ts`, whose stub put the node
  tip in `tip_height`).
- The explorer's two "Circulating" figures showed `emitted_supply`; they show `circulating_supply` (emitted less the
  burned genesis output), as the supply route defines it.
- Exact amounts on two display paths: `/address/:a/reputation` sums `fees_paid` as BigInt and answers it as `amt()`
  does (through `Number` a sum past 2^53 rounded: 2^53 - 1 + 2 answered 2^53; `test/reputation-window.test.ts`), and
  the explorer sums output values as BigInt (`sumValues`; a value past 2^53 arrives as a string and `+`
  concatenated it) and formats a negative amount past 2^53 exactly.
- Explorer: a block row's `data-h`, `data-hash` and `data-ts` attributes are escaped like every other node-sourced
  string, and the label lookups (`LABELS`, `DOMAIN_LABEL`, `DEC`, `SERIES_SRC`) read own keys only, so a
  chain-written key such as `constructor` is no label (`test/explorer-browser.test.ts`, "page helpers").
- Not changed: the `search_path` stays an unawaited `SET` on connect. Moving it into the pool's `options` dropped it
  whenever the DSN carries its own `options` (pg lets the DSN's replace the pool's: `test/boot-rebuild-timeout.test.ts`
  read the `public` schema), and an awaited form needs every statement to take its client explicitly; pg prints a
  deprecation warning for it, and the manifest's caret keeps pg 9 out.
- `/domains` orders domains with the same proposal count by their UTF-8 bytes on both backends. The tie followed the
  database's collation (bytes on SQLite, en_US.UTF-8 on the test Postgres), so the backends answered ties in
  different orders; SQLite's order is unchanged. `test/domains-order.test.ts`.
- API field removed: `/analytics/miners` no longer answers `fees_collected` per miner. It summed the fee column of
  the miner's coinbase rows, which is 0 by construction (a coinbase spends no indexed output), so it was 0 for every
  miner whatever the fees (`total_fees` of the same answer is the window's fees). Nothing in the explorer, cairn,
  cairnx, cairn-sdk or the wallet reads it (`git grep` at each `origin/master`). `test/analytics.test.ts` pins a
  miner entry's fields.
- A NUL byte (`%00`) in a path or query parameter answers 400 `{"error":"bad request"}` on both backends, in `h()`,
  which every REST route passes. Postgres refused U+0000 in a text bind, so such a request answered 500 and logged
  a stack there, and 404 or 200 on SQLite. No stored text holds U+0000 (`storableText` stores U+0001 for it).
  Printable escapes such as `%20` answer as before. `test/error-body.test.ts`.
- An `/address/:a/utxo` page costs the page. Neither planner had an index that answers "this address's unspent
  outputs in height order": SQLite read the unspent outputs of every address through `outputs(spent_txid)` and
  sorted them, and Postgres walked `outputs(height)` and filtered, reading the address's lifetime outputs. A new index
  on `outputs(addr, COALESCE(spent_txid, ''), height, txid, vout)`, with the page's unspent test written as that
  equality, and on Postgres the statistics object `st_out_addr_unspent` on the pair, make the page a seek that stops
  at the page. The object's target is 250: at the default its most-common list held 100 pairs of a 30,000-row
  sample, and a miner's few unspent outputs fell out of it in 2 of 60 ANALYZE runs on the plan test's table, which
  then planned the height walk; at 250, 0 of 200 runs did. A partial index on the unspent rows, without the object,
  planned the height walk after all 200 runs, so it was not taken. With no statistics yet, both seek the index on both
  columns and sort what they find. On 300,000 outputs (a miner's address with 90,000 outputs, 286 unspent; 1,000 small addresses; one with
  60,000 unspent), median of 30 pages, before and after: SQLite 35.76 to 1.19 ms, 36.42 to 0.43 ms and 45.36 to 3.82
  ms; Postgres 97.78 to 1.22 ms, 0.93 to 0.67 ms and 2.77 to 2.16 ms. `test/address-utxo.test.ts` pins the plan on both
  backends with a miner's shape.
- One answer, one view. `/tx/:id`, `/address/:a/txs`, `/address/:a/txs/chain/:last`, `/block/:hash/txids` and
  `/block/:hash/txs` read in two or three statements, so on Postgres a reorg's commit between them answered 200 with
  `outputs: []` for a tx with outputs, or `[]` for a block holding transactions (175 of 20,148 answers in
  `test/pg-reorg-read-race.test.ts` before; the resolver's scanner reads `/tx/:id` outputs for payment checks). Each
  is now one statement; so are `/tx/:id/merkle-proof`, `/tx/:id/status` and `/blocks/tip/hash`. `/health` (a tip
  height without its hash), `/proposal/:id` (an attestation count that is not the list's length) and the analytics
  figures (emitted supply from one tip's coinbase sum and the next tip's fees) read inside `snapshot()` in
  `src/db.ts`: REPEATABLE READ on Postgres, a deferred transaction on SQLite, which also holds against a separate
  `index` process. `test/snapshot-reads.test.ts` commits the unwind of the top block on another connection after each
  statement of each route, on both backends: red on 0.3.13's routes (6 of 6), green now. On a scratch Postgres with
  20,000 blocks (`/tx/:id`, the 25-row page of an address with 20,000 transactions, a header read as cairn's
  `/api/headers` makes it, `/block/:hash/txs`; median of 1,500 GETs, three rounds, twice before and once after):
  0.580 to 0.799 ms before and 0.569 to 0.662 ms after; 2.331 to 3.049 and 2.297 to 2.372; 0.712 to 0.857 and 0.763
  to 0.858 (the same code); 0.745 to 0.865 and 0.790 to 0.819. A merkle proof for a block stored without a header
  root is now no proof (404): it carried a root the indexer computed from its own list.
- The block writer never waits behind readers on Postgres. It shared the readers' pool and its wait cap, so a read
  flood refused its store calls with "indexer db pool saturated" (in a measured flood of slow `/address/:a/utxo`
  reads, 69 of 79 block writes) and the tip froze while it lasted. `syncOnce` now runs on a pool of one connection of
  its own (`asWriter` in `src/db.ts`), outside the readers' cap, which stays: past it a read is refused as before.
  The process holds at most `CSD_INDEX_PG_POOL` + 1 connections. `test/pg-writer-connection.test.ts` (Postgres
  only): ten passes during a flood that keeps the readers' queue full; before, passes failed with the saturation
  error.
- A backend that answers `/tip` and no block below some height costs a bounded number of reads per pass. Both reorg
  walks skipped a height the node did not answer and went on to the scan floor, one node read per indexed height
  (300 and 600 reads on a 300-block index in `test/absence-walk-bound.test.ts`; about 148,000 at the live height),
  and the pass did not fail over while it lasted; a node rebuilding its state after a restart answers that way. The
  deep part of `reconcileTipWindow` and `findReorgAncestor` now stop at the first such height and the pass changes
  nothing (8 and 10 reads). The red line holds and narrows: an absence no longer lets the forward scan unwind even the
  one height a new block's prev contradicts; that reorg completes on the pass where the node answers
  (`test/reorg-absence-clamp.test.ts` I2b now asserts no unwind on the absent pass, then the completed reorg).
- The forward scan's checkpoint-floor refusal holds at the default scan floor. With `CSD_INDEX_FROM=0`,
  `findReorgAncestor`'s "diverged down to the scan floor" (`scanFrom - 1`) and its "no reorg" were both -1, so
  against a heavier, taller chain that shares no block with the index the pass logged that it refused to unwind and
  then wrote the foreign blocks on top. "No reorg" is now its own value (`NO_REORG`). `test/checkpoint-floor.test.ts`
  (the case at scan floor 0; before, the pass wrote 2 blocks on top of the index).
- The tip pointer moves with its block: `syncOnce`'s forward write stores the block and `meta` `indexed_height` in one
  transaction (`writeBlock(b, true)`). They were two statements, and a failure between them left the block stored one
  above the pointer; the chainwork guard and the tip window read the pointer's height, so a node that then served a
  lighter block at the top height had it written over the heavier stored one with no hold. `test/tip-pointer-atomic.test.ts`
  fails the pointer write once: before, the stored top was 5 and the pointer 4.
- A `/tip` height that is not a non-negative integer is unusable. A backend answering `"abc"` gave the selection a NaN
  best height, which voided its 3-block hysteresis, and the active backend answering it, or no height, gave the tip
  window nothing to converge at: the pass unwound to the scan floor, the whole index when the index was below the
  checkpoint floor. Such a backend is now left out of the selection, and from the active backend the pass fails
  before it reads the chain. `test/rpc-tip-height.test.ts`.

## 0.3.13

- WebSocket `/ws` bounds three things one connection could grow without limit: the subscription keys it holds, the
  queue of every frame the server sends it, pongs included, and the work done for frames that arrive after it is
  dropped. A subscription key longer than any an event carries adds nothing, as a field of the wrong type already did:
  a domain over csd-codec's `MAX_DOMAIN_BYTES` (128 UTF-8 bytes, the node's limit), an address over 42 characters, a
  proposal id over 66. A key could be as long as the 64 KiB frame, so the 1,000 keys per category a connection may
  hold could pin about 196 MB of keys, and every subscribe frame, `{}` included, is acked with the whole subscription;
  a client that stopped reading and kept sending tiny frames made the server queue that ack again for each one. Each
  hello, ack and event now goes through the rule the SSE streams had (one `boundedSend` in `src/stream.ts`): past
  `CSD_INDEX_MAX_SSE_BUFFER` (4 MiB) queued, the socket is dropped with `terminate()`. The spec already listed that
  bound per connection; the code applied it to SSE only. ws's automatic pong is off (`autoPong: false`): it was
  written outside that rule, so a client that never read and sent only pings queued pongs without limit. A pong now
  echoes the ping's payload only while nothing is queued for the socket: such a client holds at most one pong and
  keeps its socket. A ping is answered when nothing is queued for the connection, so a client behind its own queued
  bytes, typically right after a large ack, can miss a pong. ws still emits the rest of a chunk it has read
  after `terminate()`; the message handler returns at once for a socket that is no longer open, so those frames build
  no ack. The ack still echoes the subscription, as README and the front door's API page document it, and is bounded
  by the key cap and the key bound; `docs/specs/indexer.md` gives the worst case per connection and for the default
  connection cap. `CFG.maxSseBuffer` is renamed `maxStreamBuffer`; the environment variable keeps its name.
  `test/ws-bounds.test.ts` (in process, ephemeral port, a client cap of 1): an over-long key adds nothing and a key
  at each bound is tracked and receives its events; at the caps the ack is queued whole and the reading client stays;
  the largest ack is measured; a client that stops reading is dropped, on the ack path and on the event path, with at
  most the bound and one frame queued, and its bus listener and slot are freed while it still holds its socket; a
  burst received before the drop builds no ack after it; a flood of pings from a client that reads nothing queues at
  most one pong; a reading client that pings with nothing queued gets each ping's payload back, and one behind
  its own acks gets a pong only for pings that met no queue. The 60 KiB case of `test/stream.test.ts`, which pins
  ws's 64 KiB frame limit, now sends 470 domains of 128 bytes in one frame of about 60 KiB instead of one 60 KiB
  domain, and that file's server listens on an ephemeral port.
- A path parameter that does not percent-decode (`/block/%E0%A4%A`) answers 400 `{"error":"bad request"}`. Express
  refused it before any route ran and its default handler sent an HTML page with the stack and the install path,
  since neither the Dockerfile nor the README sets `NODE_ENV`. The app's final error handler (`finalErrorHandler`)
  answers such an error in the routes' shape, with `Content-Type: application/json` set explicitly: a 4xx status with
  its name, anything else as `h()` does (500 `{"error":"internal error"}`, the error logged). It also answers `GET /`
  with an unsatisfiable `Range` (416) or a failing `If-Match` (412), which sendFile passes on after it has set the
  page's type. A 4xx that reaches it is not logged, where Express's default handler logged its stack for every such
  request; the 500 path logs as before. A response already started is passed to Express, which ends it. Every
  route's own error body is unchanged. `test/error-body.test.ts`.
- `test/checkpoint-floor.test.ts` pins the forward scan's checkpoint-floor refusal (`syncOnce`): a heavier, taller
  branch forking below the floor is refused by `reconcileTipWindow` and then by the forward scan, whose check no test
  turned red without.
- Corrected statements, no code change: events are emitted once per block when it is written, with the status of its
  depth then, and are not re-sent as `confirmed` when the block deepens (`src/events.ts`, `docs/specs/indexer.md`
  section 3); output values are exact from the parsed block on, while the node's JSON is parsed with `res.json()`,
  which rounds a value above 2^53 before `safeValue` (AGENTS.md, the spec's exact-integer line).

## 0.3.12

- `GET /proposals` and `GET /attestations` take `format`. `format=2` answers `{ format: 2, at, rows, next }`, each row
  with `outputs`, its transaction's outputs in output order as `[{ addr, value }]` (`addr` as `/tx/:id` gives it or
  null, `value` a JSON number up to 2^53 - 1 and a decimal string above it), so a replayer that needs who a record
  paid reads it from the feed instead of one `/tx/:id` per row. The outputs are joined to the page in its one
  statement, after the LIMIT: the same snapshot as the rows, one statement per page, and `limit` still counts rows.
  Without `format`, or with `format=1`, the answer is 0.3.11's, byte for byte; any other value is 400
  (`want format=1 or format=2`). README "The API" gives both row shapes and how an `expires_epoch` past 2^53 travels.
- `test/chain-feeds.test.ts`: the answer to the released resolver's request shape is pinned by the sha256 of 0.3.11's
  bytes, and the format-absent and `format=1` answers are equal for both feeds, three domain filters and three page
  sizes; format 2 for a proposal paying only change, one without outputs, several outputs to one address, a value
  past 2^53 and an output with no address, a fill paying a seller and a fee, the same rows and outputs paged by
  `after=` as in one page with one statement per page, and the refusal of an unknown format.
- A page of `/proposals` or `/attestations` reads its own rows. The page statement read every row of the feed, or of
  the domain, at or below the snapshot and sorted them for each page, so a full walk grew with the square of the row
  count. The cursor, the snapshot bound and the limit now apply inside the row source, which walks a new index in
  height order from the cursor, reads each row's position from `txs` and sorts only within a height. The snapshot
  check and the rows are still one statement, a missing snapshot block still answers 409 and an empty page 200, and
  format 2 still joins the outputs after the limit in that statement. A domain's attestations need two arms, since an
  attestation's domain is its proposal's: a domain under one full page (`FEED_DOMAIN_SMALL`, 1,000) of proposals and
  of attestations is read from its proposals, a larger one by walking attestations by height, and a CTE gives the
  chosen arm the page's limit and the other a limit of 0, which both engines stop at before the arm runs. On SQLite a
  domain with a page or more of proposals and few attestations still reads up to every attestation in the page's
  height range, where the old statement read every proposal of the domain; Postgres orders that arm's joins by its
  statistics and may read the domain's proposals instead.
- The answers are unchanged, byte for byte, but for the one change below. `test/_feed-diff.ts` sends each request
  through the real app twice, with the old statement (`test/_feed-page-legacy.ts`, kept for this comparison only) and
  the new one, and compares status and body. Over the bench rows below, for both feeds, the domain filters cairnx:v1,
  the small domain, a domain without rows, the empty string and none, limits 1, 7 and 1000, formats absent, 1 and 2,
  `at` as height and hash, height only and absent, and walks from the beginning, after the first row of a height with
  more rows, about two pages before the end, after the last row, past the snapshot and at the largest position the
  route accepts (2^31 - 1): at scale 1, 68,339 pages on SQLite and 68,339 on Postgres 16 with every walk to its end;
  at scale 100, 10,197 pages on SQLite and 7,668 on Postgres, every walk at limit 1000 to its end and those at limits
  1 and 7 stopped at 20 pages. The scale-100 runs started that walk at 2^31 instead, before the route refused it,
  where both statements answered 500 on Postgres and a page on SQLite; the page statement has not changed since.
  0 differences in each, and in every walk each row is strictly after the one before in (height, pos).
- The one deliberate change in an answer: `after=<height>:<pos>` with a position above 2^31 - 1 (`PG_INTEGER_MAX` in
  `src/db.ts`, the range of the 4-byte `txs.pos` on Postgres) answers 400 `{"error":"want after=<height>:<position in
  block>"}` on both backends, as any malformed cursor does. It answered 500 on Postgres, where the bind fails, and a
  page on SQLite. A block holds at most 2,000 transactions (the node's `MAX_BLOCK_TXS`, which csd-codec does not
  export), so no row's position comes near the bound and no cursor a page gave is refused. Heights, `at=` and the
  cursor's, bind against BIGINT and answer as before up to 2^53 - 1. `/address/:a/utxo` takes its `vout` bound from
  the same constant, unchanged. `test/feed-cursor-range.test.ts`, on both backends, fails without the check (500 on
  Postgres, 200 on SQLite).
- A start on Postgres runs the schema DDL and the totals rebuild each in its own transaction with
  `SET LOCAL statement_timeout = 0` and `SET LOCAL lock_timeout = 5000` (`bootTx` and `BOOT_LOCK_TIMEOUT_MS` in
  `src/db.ts`). The DDL ran under the pool's 30 s statement timeout, so on a large enough existing database an index
  build would be cancelled, the DDL rolled back, and every later start would try the same build again; it now runs
  as long as the build takes, and every other statement keeps the timeout. A lock another session holds is waited
  for at most 5 s per lock, where the DDL waited up to the 30 s timeout and the rebuild without a bound. The DDL takes
  SHARE locks on six tables, the rebuild SHARE ROW EXCLUSIVE on the two totals tables and ACCESS SHARE on what it
  reads (which waits only for ACCESS EXCLUSIVE). Past that the start fails with "the start waited 5000 ms for a lock
  another session holds", and the next store call starts again. SQLite has no statement timeout: a start waits
  `busy_timeout` (5 s) for another process's write lock, fails with "database is locked", and the next `store()` opens
  it again (5,008 ms in a run by hand), so it needs no change. `test/boot-rebuild-timeout.test.ts`: a start that
  builds the three indexes over 400,000 proposals and 100,000 attestations under a 50 ms statement timeout completes,
  and an ordinary read on its connection still times out; a start behind another session's SHARE ROW EXCLUSIVE lock
  on proposals fails with that error and the next one completes. The first fails without the DDL's
  `SET LOCAL statement_timeout` ("canceling statement due to statement timeout"), the second without the
  `lock_timeout` (the start hangs until the test kills it at 30 s).
- Indexes `proposals(domain, height)`, `proposals(height)` and `attestations(height)` (`FEED_INDEX_DDL` in `src/db.ts`)
  are in the boot DDL, so the first start of this version on an existing database builds them. On the scale-100 rows
  below the three builds took 308, 164 and 30 ms on SQLite and 347, 151 and 44 ms on Postgres 16 (a start on those
  rows took 5,992 ms without the indexes and 5,565 ms with them on SQLite, most of it the totals rebuild, and 1,058 and
  539 ms on Postgres). On Postgres the boot DDL is one multi-statement string, which runs as one transaction, where
  `CREATE INDEX CONCURRENTLY` is refused; each build holds a SHARE lock on its table, so reads go on and writes wait
  (checked on a scratch cluster), and every start already takes that lock for each existing index. The writer is the
  indexer process, which writes only after the DDL. The height indexes also serve `writeBlock`'s and `unwindAbove`'s
  deletes of proposals and attestations by height, which scanned both tables on every block write.
- `test/_backend-bench.mjs --feeds` loads n times the given feed rows into a scratch SQLite file, or with `--pg` into a
  scratch schema of a scratch Postgres, and walks both feeds in both formats per `--domains`; `--index-build` times
  the index builds and `--diff` runs the differential above. At 100 times the live counts read on 2026-11-18
  (cairnx:v1 122,200 proposals and 27,000 attestations, among 314,900 and 53,300 with a second domain and a small third
  one of 300 and 200), a full walk at `limit=1000` took, before and after, page p50 in parentheses:

  | feed, format 1 | SQLite before | SQLite after | Postgres before | Postgres after |
  |---|---|---|---|---|
  | proposals of cairnx:v1 | 27,548 ms (215.7) | 1,369 ms (10.8) | 17,086 ms (125.5) | 1,600 ms (12.0) |
  | all proposals | 116,398 ms (374.6) | 3,037 ms (7.6) | 109,344 ms (259.8) | 3,711 ms (10.6) |
  | attestations of cairnx:v1 | 7,548 ms (276.8) | 489 ms (16.6) | 2,829 ms (107.5) | 698 ms (22.7) |
  | all attestations | 4,721 ms (89.8) | 459 ms (7.7) | 3,875 ms (72.6) | 666 ms (10.9) |
  | attestations of the small domain, one page | 6.7 ms | 6.2 ms | 6.5 ms | 7.5 ms |
  | attestations of a domain without rows, one page | 0.4 ms | 0.6 ms | 1.4 ms | 2.2 ms |

  The median of 3 runs, except Postgres before (1 run), on a loaded shared host. Format 2 adds a primary-key read of
  `outputs` per page row (proposals of cairnx:v1 after: 2,780 ms on SQLite, 2,590 ms on Postgres). Timed alone on
  the same rows (median of 50 runs), a first attestation page of cairnx:v1 went from 314 to 11 ms on SQLite and from
  320 to 21 ms on Postgres. The arm choice counts a small domain's rows before reading them, so such a page costs
  more on SQLite (the small domain's 200 rows: 3.77 to 5.28 ms; a domain without rows: 0.06 to 0.17 ms) and the
  empty domain's on Postgres (0.57 to 1.41 ms), while the small domain's on Postgres went from 14.57 to 4.38 ms.
- `test/feed-page-plan.test.ts`: on a feed of 2,000 blocks, for every statement shape and a first and a late page,
  the SQLite plan holds no scan of a record table, txs or outputs, no sort of the whole row source and no read of the
  record table outside the page's range; SQLite's VM steps for a late page are at most twice the first page's; the
  rows Postgres reads from the record table are those of the page and the heights at its ends (for a domain under
  `FEED_DOMAIN_SMALL`, its own rows, counted and then read); the statement it
  replaced fails each check; a start creates the indexes on a database that lacks them; the deletes by height search
  them. `test/feed-page-equivalence.test.ts` runs the differential on a chain written through `writeBlock`, before
  and after a reorg, through either arm, and shows it fails on a reordered reference.

## 0.3.11

- The coinbase-totals maintenance no longer reads coinbase outputs whose row sits at another height than their `txs`
  row (`COINBASE_WHERE.txAtHeight` and `txAbove`, one probe per block write and per unwind). Since 0.3.9 an output and
  its `txs` row are written in one turn and deleted by the same height (a repeated txid writes nothing,
  `src/indexer.ts` `SQL_FIRST`), so the probes returned no row: with each one made to throw on a row, 62 tests of the
  write, reorg and totals suites ran with 0 failed (SQLite: 60 passed, 2 skipped; Postgres: 59 passed, 3 skipped),
  while a hand-made row of that shape made both throw. A database written before first occurrence that still holds
  such a row is re-indexed from empty, and the start's rebuild repairs `coinbase_totals` in any case.
  `test/coinbase-totals.test.ts` no longer checks the two plans.

- The Dockerfile installs with `npm ci --omit=dev --no-audit --no-fund` only. It fell back to `npm install`, which
  resolves the caret ranges in `package.json` afresh when the lockfile install fails; a failed install now fails the
  build. `--no-audit` keeps the build from posting the dependency tree to the registry.

- Comments in `src/db.ts` and `src/indexer.ts` state constraints only. The timing dropped from `src/db.ts` covered the
  coinbase rebuild alone; 0.3.10's entry gives both rebuilds, measured at 1,000,000 outputs. The note that a database
  with history rows of one repeated txid at two heights (written before first occurrence) serves a transaction count
  one short after an unwind until the next start, and is re-indexed from empty, stays in the `src/db.ts` bullet of
  AGENTS.md's Architecture section.

- README's "Run your own" and AGENTS.md's dev workflow install with `npm ci` (the committed lockfile) instead of
  `npm install`, for the same reason as the Dockerfile.

## 0.3.10

- `/address/:a` reads one row of the new table `address_totals` instead of summing every output and counting every
  history row of the address on each call. Anyone can add outputs to any address cheaply, and the old read grew with
  them while holding a connection of the pool the block writer and the resolver's reads share. The answer is
  unchanged, byte for byte: funded, spent, balance, `tx_count` (distinct txids in the address's history) and
  `utxo_count`, as 0.3.9's scan computed them. `/analytics/supply` and the plain-text supply routes read the zero
  address's balance (the burned figure) through the same function, so they read that one row too.
- The table is kept the way `coinbase_totals` is: rebuilt from the rows at every start of either backend, and kept
  equal to that aggregate inside every `writeBlock` and `unwindAbove` transaction, under one Postgres lock on both
  tables. A block write reads its height's share of the aggregate before its clear and after its writes and moves the
  table by the difference, one upsert per address that changed; an unwind subtracts the share above the ancestor. A
  repeated txid writes no row (0.3.9), so it changes no total.
- Each sum is held as two columns, the sums of value >> 32 and of value & 0xFFFFFFFF, so funded and spent stay exact
  past 2^63 (on SQLite 0.3.9's scan failed for such an address; on Postgres it answered the same figure). The start's
  rebuild reads every `outputs` and `address_history` row once: on a loaded test host, for 1,000,000 outputs and
  1,500,000 history rows, 1.8 s on Postgres and 8.3 s on SQLite, where the `coinbase_totals` rebuild took 1.7 s and
  17.1 s on the same rows.
- `test/address-totals.test.ts`: seeded walks of writes, re-writes and unwinds with spends and repeated txids compare
  the table with the aggregate after every step and `/address/:a` with 0.3.9's answer for every address; the same
  through `syncOnce` and two reorgs on the repeat chain; sums past 2^63; a start's rebuild; a writer waiting for
  another process's rebuild on Postgres; the maintenance reads' indexes; the route's cost for an address of 50,000
  outputs against one of one output. `test/_repeat-chain.ts` dumps the table, so the first-occurrence suites compare
  it with a fresh index too. `test/address-utxo.test.ts`, `test/json-safe-read.test.ts` and `test/analytics.test.ts`
  (whose burn figure reads the table) write rows by hand and start the store again before they read, as a
  deployment's start rebuilds the table.

- The live gate `test/_live_check.mjs` pages the coinbase payee's history (`/address/:a/txs`, then
  `/address/:a/txs/chain/:last_seen_txid`) down to the height of the coinbase's first occurrence, at most 4,000
  pages. It read only the first page (25 newest), so on a correct index it failed when the checked block's coinbase
  was first held more than a page of that payee's history earlier, as a miner's repeated coinbase is
  (`test/live-check.test.ts`: 30 blocks back now passes; a history without the coinbase fails, also when the next-page
  route answers the first page again).

- `test/first-occurrence.test.ts` pins `/block/:hash/txs` to the block's own order where a repeated txid's first
  position is higher than a later transaction's position in the repeating block (ordered by the rows' positions the
  suite passed on SQLite). No code change.

- CI runs on Node 26 (`.github/workflows/ci.yml`, both jobs), the version the maintainers' host runs since
  2026-11-12; AGENTS.md says so. `engines` stays `>=22` (what `node:sqlite` needs); no dependency or lockfile change.

- On Postgres the start's rebuild of `coinbase_totals` and `address_totals` runs without the pool's 30 s statement
  timeout (`SET LOCAL statement_timeout = 0` in its own transaction). The rebuild reads every `outputs` and
  `address_history` row, which grows with honest use and with rows anyone can add, and under the cap it failed every
  start once it took longer. Every other statement keeps the 30 s cap (`test/boot-rebuild-timeout.test.ts`: a store
  opened with a 100 ms timeout starts over 300,000 rows of each, and a read on that connection is still cut off).

- The Dockerfile builds on `node:26-slim` (was `node:22-slim`), the major CI tests.

## 0.3.9

- A transaction id keeps the place of its first occurrence: the lowest height the indexed chain holds it at and its
  position in that block (the rule of csd-sdk `packages/cairnx/CONVENTION.md` section 32, M4). When a block holds a
  txid that `txs` already holds, from a lower height or from earlier in the same block, `writeBlock` lists that
  position in the new table `tx_repeats` and writes nothing else: the rows in `txs`, `outputs`, `proposals` and
  `attestations` stay where they are, no spend marker and no `address_history` row is written, and the event stream
  carries no second proposal or attestation event. Before, the later block's write moved the one row to its own
  height. An output keeps its first spender. `/tx/:id`, its status and proof, the address lists, `/proposals`,
  `/attestations` and the per-domain and per-proposal lists therefore name one place per txid, the same at every
  snapshot, and after an unwind and replay every table equals a fresh index of the chain that is left.
- A block's transaction list is complete. `/block/:hash/txids`, `/block/:hash/txs` and the list a merkle proof is
  built from read `txs` and `tx_repeats` together, so each block that holds a txid lists it at its position and the
  proof of any transaction folds to the header root of its block. In `/block/:hash/txs` the row of a txid first held
  by an earlier block is that transaction's one row, with the earlier height and position.
- `tx_repeats(height, pos, txid)` is created at start on an existing database of either backend, with no manual step
  and no change to a stored row. On a chain where no txid is held twice it stays empty, and the rows, the API answers
  and the events are what 0.3.8 gives. A block write issues one more statement than before, the `tx_repeats` clear of
  its height; per transaction the count is unchanged (one primary-key read on `txs` takes the place of one
  coinbase-totals read).
- Not changed: an output a later occurrence creates again stays one row in its first state, so balances, the unspent
  list, `coinbase_totals` and the supply figures count it once. With `CSD_INDEX_FROM` above 0 the indexer holds
  nothing below that height, and first means first at or above it (README "Honest limits").
- `test/first-occurrence.test.ts` (through `syncOnce` against a mock node: the place in every table, one event, whole
  blocks and folding proofs, and the tables after each reorg against a fresh sync; seeded walks of writes and unwinds
  against a fresh index; a database created before the table), `test/first-occurrence-floor.test.ts`, and
  `test/coinbase-totals.test.ts`, whose case for a coinbase held again now checks that its first outputs stay counted.
- The live gate `test/_live_check.mjs` checks a txid that block tip-2 holds again at its first occurrence: the
  served proof must name an earlier block or position and verify against that block's node header, and the node's
  block tip-2 must hold the txid at its position. Before, it wanted every proof to name block tip-2 and failed on a
  correct index (`test/live-check.test.ts` runs it against a mock node, on correct and on altered indexes).
- AGENTS.md and the `writeBlock` comment say that `syncOnce` writes no height below the stored tip only while the
  `meta` tip pointer is at most one below the highest stored block; nothing in `src/` sets it lower, and a pointer
  deleted or set back by hand over stored blocks makes `syncOnce` rewrite stored heights in place. No code change.
- Dependencies: `body-parser` 1.20.9 and `qs` 6.16.2 (both through express) in `package-lock.json`; `package.json`
  is unchanged.

## 0.3.8

- The domain and uri of a Propose are text its author chooses. The indexer now stores and serves each U+0000 in them as
  U+0001, the same on SQLite and Postgres, and the rows, the API and the event stream carry that one string
  (`storableText` in `src/decode.ts`, applied where `src/rpc.ts` reads a block). JSON refuses U+0001 unescaped as it
  does U+0000, so the stored text parses as JSON exactly when the node's does, and a domain keeps its other characters.
  Text without U+0000 is stored and served as before. `test/storable-text.test.ts`.
- The reconcile gate `test/_reconcile.mjs` compares the node's per-domain counts with the indexer's after the same
  replacement, adding up node domains that share one stored form.

## 0.3.7

- CI: every job runs on `ubuntu-24.04` instead of `ubuntu-latest`. GitHub moved `ubuntu-latest` to 26.04, where
  playwright-core refuses to install its headless shell (cairn's CI failed at that step on 2026-11-05).
  `test/ci-workflow.test.ts` refuses a job on a `-latest` image.
- `/health` gains `build` (`commit`: the first 7 characters of the checkout's HEAD this process loaded, as cairn's
  `/api/health` gives it, read once at start; `startedAt`) and `checkpoint_floor` (the unwind floor in force), so a
  live query tells a tag from a later commit and shows which floor a process holds. The commit is read with a command-scope `safe.directory`, since a service user that does
  not own the tree gets "dubious ownership" from git otherwise, and is `unknown` when git or the checkout is missing.
  `test/health.test.ts`.
- CI's exact-pin step checks csd-crypto as well as csd-codec and csd-light; a caret on csd-crypto (the signer and
  payee address derivation) passed it. `test/ci-workflow.test.ts` runs the step's script on this package.json and on
  a copy with each of the three floated.
- The explorer called every issuer-mint token "fixed supply" (home card) and "Fixed supply: only the issuer could mint
  (no dilution)" (token page), and a deploy record "issuer-mint (fixed)", though cairnx lets the issuer mint up to the
  max supply. It now follows the rule of /trade's token cards: "fixed supply" only once an issuer-mint token is minted
  to its max, otherwise "issuer mint", and the token page says how much more the issuer can mint. Open mint is
  unchanged. `test/explorer-browser.test.ts`.
- `GET /address/:a` gains `chain_stats.utxo_count` (the unspent outputs, counted in the same pass over the address's
  outputs that sums funded and spent, which were two queries before), and the explorer's address page shows it
  instead of reading `/address/:a/utxo` only to count the rows. `/address/:a/utxo` answers at most 1,000 rows a call,
  in (block height, txid, vout) order, with `after=<block_height>:<txid>:<vout>` for the next page; it answered up to
  100,000 rows a call, so an address built with many small outputs made every call serialise its whole set on the
  indexer's event loop. A caller that reads the whole set must now follow `after` (cairn-sdk's `addressUtxo` reads
  one call). The row shape is unchanged. `test/address-utxo.test.ts`, and the
  explorer browser test checks the page makes no `/utxo` read.
- `/analytics/richlist` reads the top 500 holders once per tip and answers each `?limit` with a slice of it; each
  distinct limit from 1 to 500 was a full `GROUP BY` scan of the unspent outputs per tip, so a caller varying the
  limit could run 500 scans a block. The answer for every limit is unchanged. `memoByTip` caches the computation's
  promise before it settles, so concurrent reads at a new tip (every open explorer tab, `/health`'s counts,
  `/domains`) share one scan instead of each running it, and drops a rejected one, so a failed read is not kept for
  the tip. `test/analytics-memo.test.ts`; `test/analytics.test.ts` now also pins that a store error on the supply
  query answers the plain-text supply routes with 500 and no number, and that the empty index's 503 is `text/plain`.
- A WebSocket client could end the indexer process, the sync loop with the API: a subscribe frame of `null`, or
  with `track-domain` or `track-address` not an array, threw in the message handler, and a frame ws refuses (one
  that is not UTF-8) was emitted as an `error` with no listener. The handler now ignores a frame that is not a JSON
  object and a field that is not an array, closes only its own socket (1011) if handling still throws, and every
  socket, one refused over the client cap (1013) included, gets an `error` listener before anything else. Frames are capped at 64 KiB by ws's `maxPayload` (closed with 1009 before they
  are buffered; the default was 100 MiB, checked only after buffering). `test/stream.test.ts` runs these against a
  server in a child process.
- `GET /analytics/supply/total` and `GET /analytics/supply/circulating`: the total and circulating supply in whole CSD
  as a bare `text/plain` number, exact (bigint math, trailing zeros trimmed), the form CoinMarketCap asks a listing to
  serve; an empty index answers 503 without a number. Total supply is emitted supply less the unspent balance of the
  zero address, which the genesis coinbase pays and nobody holds a key for; circulating supply equals the total, since
  CSD launched by proof of work with no premine and no reserve wallets. `/analytics/supply` gains `burned_supply`,
  `total_supply` and `circulating_supply` (base units, as `emitted_supply`); its other fields are unchanged.
  `test/analytics.test.ts`, `test/analytics-memo.test.ts`.

## 0.3.6

- The explorer takes the site's shell parts by name (Plan 89 wave R11): its tab icons are the site's (the Cairn mark,
  cairn's `/favicon-32.png`, `/favicon.svg` and `/apple-touch-icon.png`) instead of its own green squares, and its
  content sits in the site's one column, cairn's `--page-max` (1280 px) with `--page-pad` inside it, instead of its own
  1200 px. Through the front door its edges are now the header's at every width (measured with cairn's shell: 16, 24,
  104 and 344 px at 390, 1280, 1440 and 1920; before, 40 px inside the header on desktop). On a direct indexer hit the
  column is 1280 px with 24 px inside, and the icons are absent. `test/explorer-shell-parts.test.ts`.
- The page-layer test also rejects a sibling combinator or a :root rule that leads out of the explorer.

## 0.3.5

- The explorer's stylesheet no longer restyles cairn's shell. Its rules sit in the `page` cascade layer, which outranks
  the shell's `components` layer whatever the specificity, so its element rules reached the first-visit Terms dialog:
  `button` drew "Agree and continue" in the button's own colour (an invisible label, both themes), `h2` shrank the
  title to 15 px and `:focus-visible` squared the dialog's corners. Every rule outside the tokens layer now starts from
  the explorer's content, `:where(.ex-wrap)` (no change in specificity), or from its own classes and ids. Through cairn's
  front door the explorer's content is unchanged (a computed-style diff of every element: 9 routes, both themes,
  1280 and 390 px, 0 differences), and the shell draws as on cairn's other pages: the Terms dialog, and the footer's
  toggle and theme buttons, which took the page's link and button rules before. The standalone brand keeps its hover
  underline and focus ring. `test/explorer-page-layer.test.ts` reads every style block and fails on a selector that
  reaches outside the explorer.

## 0.3.4

- `GET /address/:a/coinbase` and `GET /miners/coinbase?limit=N` (#17): lifetime coinbase totals per address from a
  maintained table, `coinbase_totals`, kept equal to the aggregate over `outputs` and `txs` inside every block write
  and unwind and rebuilt from the rows at every boot (about 0.3 s on Postgres at mainnet size), so a read is one row,
  for cairn's miner statistics (cairn #145). SQLite transactions begin IMMEDIATE, so a
  writer waits for another process's write lock instead of failing.
- The explorer on cairn's shell and the design direction (#16, #18): the site header, theme and tokens from cairn's
  origin (a fallback block on a direct hit), measured against the approved preview; a failed or rate-limited read is
  the failed state, never a miss or a verdict; every resolver read through one function with four outcomes.
- The explorer's verdicts come only from `/cairnx/records`: a failed or missing chunk leaves its records unread
  instead of falling back to the cached `/cairnx/log` (which could replace a current refusal with an old applied
  verdict), and a failing `/blocks/recent` is the failed view instead of a block-by-block read (the close review's
  second read of its removals).

## 0.3.3

- `GET /proposals` and `GET /attestations` (#14): `after` now needs the hashed snapshot `at=<height>:<hash>` and
  answers 400 without it (no `at`, or `at=<height>` alone), since a height-only snapshot cannot detect a reorg and a
  walk across one mixed the new chain's rows with the orphaned ones.
- The explorer (#14) words a CairnX Propose line with its effect ("Minted", "Finalized name") only when the resolver
  applied the record; without a verdict (standalone, or the read failing) it reads as the request, a refused record
  struck through.
- Tests only: each test database under `/tmp` is removed with its `-wal` and `-shm` files when the test process
  exits (`test/_tmpdb.ts`); two tests that pinned no behaviour are gone, and the `/domains` and `/address/:a` reads
  they hit moved to `test/json-safe-read.test.ts`.

## 0.3.2

- `GET /blocks/at-or-after/:time`: the lowest-height block whose time is at or after `time`, with the tip height,
  over a new `blocks(time, height)` index (created at start on both backends).
- `GET /proposals` and `GET /attestations`: every proposal or attestation, or those of one domain, in chain order
  (height, then position in the block), paged under a snapshot block with a keyset cursor; a reorg at or below the
  snapshot answers 409. These are the reads cairn's chain scanner served (its Uplink tally and publisher, network
  figures and legacy projection).
- The explorer (`public/explorer.html`, #12) words an Attest on a CairnX offer or bid by the resolver's verdict
  (`/cairnx/record`): "Bought", "Cancelled", "Reserved" only when CairnX applied it, a request line otherwise, a refused
  record struck through with its reason; the "★ primary" badge from the resolver's primary pick; token-priced amounts
  scaled by the token's decimals or labelled base units; the token note no longer calls delivery atomic.

## 0.3.1

- `@inversealtruism/csd-light` 0.1.21 to 0.1.24, `@inversealtruism/csd-crypto` 0.1.16 to 0.1.19 and
  `@inversealtruism/csd-codec` 0.1.16 to 0.1.18 (the codec both of them require; the install resolves one copy).
- The ROUTE-1 checks come from csd-light: `src/rpc.ts` drops its copy of `tipHeaderPowOk`, and its
  `contenderPlausible` reads the local anchor and passes the settings to csd-light's. Routing verdicts are unchanged.
- `addrFromScriptPubkey` comes from csd-crypto. For every script_pubkey the node writes (0x and 40 lowercase hex)
  the address is unchanged. A script_pubkey with surrounding whitespace now yields the address the node's own
  parser reads, where it yielded none; a non-string one yields none, where it threw while the block was written.

## 0.3.0

Removed, since the content swarm they served is gone (owner decision P-5, 2026-10-13):

- `GET /registry/peers`, `/registry/gateways`, `/identity/:handle`, `/address/:a/identity` and `/content/0x<hash>`,
  with `src/registry.ts`, `src/identity.ts` and the `CSD_SWARM_GATEWAY` setting. Those routes now answer 404.
- The `@inversealtruism/csd-registry` dependency.

## 0.2.13

Dependency changes only; no source change.

- `@inversealtruism/csd-light` 0.1.19 to 0.1.21.
- `@inversealtruism/csd-crypto` 0.1.15 to 0.1.16 and `@inversealtruism/csd-registry` 0.1.17 to 0.1.18, so the install resolves a single `csd-codec` (0.1.16) and a single `csd-crypto` (0.1.16). Before this, `csd-crypto` 0.1.15 carried its own nested `csd-codec` 0.1.15 next to the top-level 0.1.16.
- Security patches within existing ranges: `express` 4.22.3 with `proxy-addr` 2.0.8 (GHSA-jqcg-44mw-7w3h; not
  reachable here, the indexer sets no `trust proxy`), `qs` 6.16.0 (GHSA-4mjr-xmp4-gh2g, GHSA-x5fp-wj9c-mxmx),
  `body-parser` 1.20.8, `esbuild` 0.28.2. `npm audit` reports 0 vulnerabilities.
