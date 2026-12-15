# Error Codes

Every error thrown by the toolkit starts with its code. Health problems are never
thrown: `TrancoHealth.check` returns a red report with a `situation` instead.

## Days — `TRANCO-CAL-*` (`TrancoCalendar`)

| Code | Meaning |
|------|---------|
| TRANCO-CAL-001 | value is not a calendar day `YYYY-MM-DD` |
| TRANCO-CAL-002 | count of days to add is not an integer |
| TRANCO-CAL-003 | range starts after it ends |
| TRANCO-CAL-004 | range longer than 20 000 days |
| TRANCO-CAL-005 | month is not `YYYY-MM` |

## Download — `TRANCO-DOWNLOAD-*` (`TrancoDownloader`)

| Code | Meaning |
|------|---------|
| TRANCO-DOWNLOAD-001 | a setting is missing or wrong (fetch, folder, user agent, numbers, callbacks) |
| TRANCO-DOWNLOAD-002 | day is not `YYYY-MM-DD` |
| TRANCO-DOWNLOAD-003 | the list info answered an HTTP error status |
| TRANCO-DOWNLOAD-004 | the list download answered an HTTP error status |
| TRANCO-DOWNLOAD-005 | the download is not a list (first line is not `1,<domain>`) |
| TRANCO-DOWNLOAD-006 | Tranco answered the list of another day |
| TRANCO-DOWNLOAD-007 | a request failed after all retries (HTTP 429/5xx and network errors are retried, other statuses are not) |
| TRANCO-DOWNLOAD-008 | raw folder does not exist |
| TRANCO-DOWNLOAD-009 | a day is listed in its `.json` but its `.csv.gz` is missing |

## Database — `TRANCO-STORE-*` (`TrancoStore`)

| Code | Meaning |
|------|---------|
| TRANCO-STORE-001 | connection, `nowIso` or `onStep` missing |
| TRANCO-STORE-002 | an entry is broken (day, status, file, rows, providers) or a day appears twice |
| TRANCO-STORE-003 | `loadedDays` is not an array |
| TRANCO-STORE-004 | `stageCatalog` is not the name of an attached database |
| TRANCO-STORE-005 | staged raw lists do not match their `.json` (row count or ranks 1..n) |
| TRANCO-STORE-006 | a month wrote another number of rows than it staged; the month is rolled back |

## Queries — `TRANCO-QUERY-*` (`TrancoQuery`)

| Code | Meaning |
|------|---------|
| TRANCO-QUERY-001 | connection is not an open DuckDB connection |
| TRANCO-QUERY-002 | domain is not a registrable domain in lower case |
| TRANCO-QUERY-003 | number of domains outside the allowed range (compare 2..10, snapshot 1..500) |
| TRANCO-QUERY-004 | `interval`, `direction` or `measure` not one of the allowed values |
| TRANCO-QUERY-005 | suffix is not a domain ending such as `de` or `co.uk` |
| TRANCO-QUERY-006 | limit outside 1..1000 or offset outside 0..1000000 |
| TRANCO-QUERY-007 | the database holds no list yet |
| TRANCO-QUERY-008 | more than 1000 points in a series; use a shorter range or a longer interval |
| TRANCO-QUERY-009 | band outside 1..1000000 |
| TRANCO-QUERY-010 | `from` is after `to` (movers: not before) |
| TRANCO-QUERY-011 | day outside the stored lists, or no list within 31 days before it |
| TRANCO-QUERY-012 | day is not `YYYY-MM-DD` (or `first` / `latest` where allowed) |
| TRANCO-QUERY-013 | search word is not 2..63 letters, digits or hyphens (no dots, at least one letter or digit) |

## Health — `TRANCO-HEALTH-*` (`TrancoHealth`)

| Code | Meaning |
|------|---------|
| TRANCO-HEALTH-001 | `DuckDBInstance` is not the class of `@duckdb/node-api` |
| TRANCO-HEALTH-002 | file path missing |
| TRANCO-HEALTH-003 | `staleAfterDays` is not an integer >= 1 |
| TRANCO-HEALTH-004 | `nowMs` is not a timestamp |

Situations of a red report: `directoryMissing`, `fileMissing`, `unreadable`
(often: an update writes the file), `incomplete`, `empty`. Warning: `stale`.

## Scripts — `TRANCO-SCRIPT-*` (`scripts/`)

| Code | Meaning |
|------|---------|
| TRANCO-SCRIPT-001 | a required environment variable is missing |
| TRANCO-SCRIPT-002 | a number, memory limit or thread count is malformed |
| TRANCO-SCRIPT-003 | `TRANCO_GAP_MS` below 1000 (the API allows one request per second) |
| TRANCO-SCRIPT-004 | Tranco did not name a latest list |
| TRANCO-SCRIPT-005 | `TRANCO_FROM` is before the first list (2019-02-18) |
