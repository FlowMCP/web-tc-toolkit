# web-tc-toolkit

[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Version:** 0.2.0

FlowMCP add-on for the **full history of the daily Tranco lists**: the one
million most popular registrable domains of the world, one list per day since
2019-02-18. Every list is downloaded once, kept as a raw file and loaded into a
single local DuckDB file that grows month by month. The file answers how a
domain developed over the years, how competitors compare, where hundreds of
domains stand on one day, which domains lead per ending, which domains carry a
word in their name, and who climbed, fell, entered or left a top band, offline
and without rate limits.

The Tranco API itself keeps only the ranks of the last six weeks per domain;
FlowMCP reads those live through the `trancoapi` schema. This toolkit is the
local counterpart behind the `trancolocal` schema.

## Runtime category

**Local file** (like `web-cc-toolkit`). The toolkit never imports the DuckDB
driver; the caller opens the file and passes the connection in. In FlowMCP the
schema declares `requiredLibraries: [ '@duckdb/node-api', 'web-tc-toolkit',
'tldts' ]` and the CLI injects them.

## Install

```bash
npm install github:FlowMCP/web-tc-toolkit
```

`@duckdb/node-api` is an optional peer dependency: only the caller that opens a
database needs it. The toolkit itself has no dependencies.

## Data layout

| Place | Content |
|-------|---------|
| `<drive>/data/tc/raw/<YYYY>/<YYYY-MM-DD>.csv.gz` | the list of a day, `rank,domain`, about 9.6 MB gzipped |
| `<drive>/data/tc/raw/<YYYY>/<YYYY-MM-DD>.json` | what Tranco said about the day: list id, providers, window, rows; written last, marks a finished day |
| `<drive>/data/tc/work/` | scratch database and DuckDB spill files of an update |
| `~/.flowmcp/data/tc/tc-ranks.duckdb` | the database the tools read, a real file on the local disk; `~/.flowmcp/resources/tc` links to `../data/tc` |

Raw lists and scratch files stay on an external drive; the database lies on the
local disk, so the tools answer without the drive. Only an update needs both.
The repository holds code only; raw lists and databases are never committed.

### Tables

| Table | Rows | Order | Use |
|-------|------|-------|-----|
| `domains` | `id, domain`, every name once | per load, by name | name to id and back |
| `ranks` | `domain_id, day, rank` | finished months, each sorted by `domain_id, day` | the archive |
| `ranks_recent` | `domain_id, day, rank` | the unfinished month, same order | rebuilt on every update |
| `days` | `day, status, list_id, providers, start_date, end_date, created_on, row_count, part` | — | one row per known day, also days without a list |
| `meta` | `key, value` | — | first and last day, counts, update time |
| `daily_ranks` | view: `ranks` and `ranks_recent` together | | |
| `ranked` | view: `daily_ranks` with the domain name | | |

### Why this structure

A domain name is stored once; a day costs only three numbers per domain. The
order inside a month decides what a question costs. Measured on 20 real days
(1.13 million names):

| Order of the rows | per day | history of one domain |
|-------------------|---------|-----------------------|
| by day and rank | 2.4 MB | reads the whole domain column of the file |
| by month, inside by domain and day (chosen) | 3.4 MB | reads one small block per month, about 0.1 s |

Sorted by day, the rank is free (it is the position) and the domain number
costs about 21 bits. Sorted by domain, the rank costs about 20 bits, because
ranks below the top 100 000 move a lot from day to day. The chosen order costs
about a third more space and turns every question that starts from a domain
into a fraction of a second. A day still reads only its own month.

Storing only changed ranks does not help: on two consecutive days 98 % of the
domains had another rank and about 20 000 domains were new.

### Size

About 3.4 MB per day plus the names (about 12 bytes each, some 20 000 new names
per day). Built from 2019-02-18 to 2026-12-14 (2 857 days, none missing), the
file holds 2.857 billion ranks of 8.2 million names in 10.2 GB, about 3.6 MB per
day; each further year adds about 1.3 GB. The raw lists take about 9.6 MB per
day (26 GiB for that range) and are kept so the database can be rebuilt without
asking Tranco again.

### Updates

A month counts as finished when every calendar day has a `.json` (a list or the
note that Tranco has none). A finished month is loaded once, in one
transaction, sorted, and never touched again. The unfinished month lives in
`ranks_recent` and is rebuilt from its raw lists on every update. An update
after two months away therefore downloads the missing days, archives the months
that are now complete and rebuilds the current one. A month with a download gap
stays in `ranks_recent` and is reported until the gap is filled.

## Download

```bash
TRANCO_RAW_DIR=/Volumes/<drive>/data/tc/raw \
TRANCO_FROM=2019-02-18 TRANCO_TO=latest \
TRANCO_GAP_MS=1500 TRANCO_RETRIES=6 TRANCO_RETRY_DELAY_MS=15000 TRANCO_TIMEOUT_MS=180000 \
taskpolicy -c background nice -n 19 node scripts/download-lists.mjs
```

One request per second at most (the API limit; `TRANCO_GAP_MS` below 1000 is
refused). Days that already have a `.json` are skipped, so the same command
resumes after a stop and fetches only new days later. Throttled, a day takes
10 to 70 seconds depending on the load of the machine; the full history took
about twelve hours with downloading and loading side by side.

## Update the database

```bash
TRANCO_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js \
TRANCO_RAW_DIR=/Volumes/<drive>/data/tc/raw \
TRANCO_DB=$HOME/.flowmcp/data/tc/tc-ranks.duckdb \
TRANCO_STAGE=/Volumes/<drive>/data/tc/work/stage.duckdb \
TRANCO_TEMP=/Volumes/<drive>/data/tc/work/tmp \
TRANCO_MEMORY_LIMIT=1GB TRANCO_THREADS=1 \
taskpolicy -c background nice -n 19 node scripts/update-db.mjs
```

Each staged day is checked against its `.json` (row count, ranks 1..n) and each
written month against the staged rows; a mismatch rolls the month back. The file
is locked while the update runs. Throttled with one thread, a month takes about
seven minutes and DuckDB stays below 1 GB of memory.

## Query

Every method takes an open connection (dependency injection). Domains must be
registrable domains in lower case; the caller reduces hosts and addresses (the
FlowMCP schema does so with the Public Suffix List). `from` accepts `first`,
`to` and `day` accept `latest`. A day without a list is answered with the closest
earlier list, and the result names the day used.

```js
import { TrancoQuery } from 'web-tc-toolkit'

await TrancoQuery.coverage( { connection } )
await TrancoQuery.history( { connection, domain: 'example.de', from: 'first', to: 'latest', interval: 'month' } )
await TrancoQuery.compare( { connection, domains: [ 'a.de', 'b.de' ], from: '2025-11-25', to: 'latest', interval: 'week' } )
await TrancoQuery.snapshot( { connection, domains: [ 'a.de', 'b.com' ], day: 'latest', compareDay: '2025-11-25' } )
await TrancoQuery.top( { connection, day: 'latest', suffix: 'de', limit: 50, offset: 0 } )
await TrancoQuery.search( { connection, word: 'getraenke', day: 'latest', suffix: 'de', limit: 50 } )
await TrancoQuery.movers( { connection, from: '2025-11-25', to: 'latest', direction: 'entered', measure: 'ratio', band: 100000, suffix: 'de', limit: 50 } )
```

| Method | Answers |
|--------|---------|
| `coverage` | first and last day, listed days, days without a list, provider periods |
| `history` | latest, earliest, best and worst rank, change in places, series per day, week (from Monday) or month |
| `compare` | 2..10 domains with the same summary and series, most popular first |
| `snapshot` | 1..500 domains on one day, optionally against a second day |
| `top` | the top of a day, optionally of one ending, paged |
| `search` | domains of a day whose name contains a word, best rank first, with the total of hits |
| `movers` | `climbers`, `fallers`, `entered` or `left` a top band between two days, by `ratio` or `places` |

Every answer that spans days names the providers per period in `sources`.

### Word search

`search` looks at the names first and at the ranks second: it searches all
names of the history (8.2 million in the full file), then reads the ranks of
the matching names on the requested day. The word is folded to lower case and
may hold letters of any script, digits and hyphens (2..63 characters, no dots).

The lists keep names with umlauts and other letters in punycode
(`allestörungen.de` is `xn--allestrungen-9ib.de`), so a plain text search would
miss them. `search` therefore

- decodes every punycode name to Unicode before comparing, and compares plain
  names as they are;
- searches the word as typed, its German transliteration (`störungen` →
  `stoerungen`, `straße` → `strasse`) and the word with umlauts (`getraenke` →
  `getränke`, every `ae`, `oe`, `ue`).

The answer names every searched form in `searchedForms`, the number of decoded
punycode names, the names of the history with the word (`namesInHistory`), the
hits of the day (`total`) and `truncated` when `limit` cut the list. Each hit
gives `rank`, `domain` as listed, its `unicode` form and the `matchedForm`.

Measured on the full file with one thread and 1 GB of memory: 2 to 6 seconds per
search on a quiet machine, longer under heavy load. On the list of 2026-12-14,
`getraenke` finds 6 domains (41 names in the history), `störungen` finds
`allestörungen.de`, `allestörungen.at` and `bzga-essstoerungen.de`.

## Health

```js
import { TrancoHealth } from 'web-tc-toolkit'

const report = await TrancoHealth.check( { DuckDBInstance, file, staleAfterDays: 7, nowMs: Date.now() } )
// { status: 'green' | 'red', situation, warnings: [ 'stale' ]?, file, firstDay, lastDay, listedDays, missingDays, domains, rows, providerPeriods }
```

It never throws for the state of the file and names the file, never the full
path. `unreadable` usually means an update is writing the file.

## Scope and caveats

- The standard daily list only: top one million, registrable domains
  (`filterPLD`), no subdomains.
- The providers changed over the years (Alexa and Quantcast in the early lists;
  Chrome User Experience Report, Cloudflare Radar and Farsight later). Ranks are
  comparable within one provider period; across a change only roughly. The
  `days` table keeps the providers of every day.
- Each list averages the providers over 30 days, so a rank reacts slowly.

## Data policy & attribution

Lists from [Tranco](https://tranco-list.eu/) (V. Le Pochat et al., "Tranco: A
Research-Oriented Top Sites Ranking Hardened Against Manipulation", NDSS 2019);
cite Tranco when ranks are published. The provider lists carry their own
licences (for example Majestic CC BY 3.0, Chrome UX Report CC BY-SA 4.0,
Cloudflare Radar CC BY-NC 4.0).

## Error codes

See [docs/error-codes.md](./docs/error-codes.md): `TRANCO-CAL-*`,
`TRANCO-DOWNLOAD-*`, `TRANCO-STORE-*`, `TRANCO-QUERY-*`, `TRANCO-HEALTH-*`,
`TRANCO-SCRIPT-*`.

## Tests

```bash
npm test                   # unit tests, node --test, no dependencies
npm run test:coverage:src  # with coverage (>= 80 % enforced)
TRANCO_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:duck   # real DuckDB, synthetic lists over two months
```

## License

MIT
