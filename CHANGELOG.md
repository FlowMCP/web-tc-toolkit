# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-15

### Added

- `TrancoQuery.search`: domains of one day whose name contains a word, best
  rank first, with the total of hits and a `truncated` flag. Names are searched
  first, ranks second. Punycode names are decoded to Unicode before comparing,
  and the word is also searched in its German transliteration and with umlauts;
  the answer names every searched form.
- Error code `TRANCO-QUERY-013` for a search word that is no part of a name.

## [0.1.0] - 2026-12-14

Initial release: download of the daily Tranco lists into a raw folder, one
DuckDB file with every name once and finished months sorted by domain, updates
month by month, queries (history, compare, snapshot, top, movers, coverage) and
a health check.
