import { domainToUnicode } from 'node:url'
import { TrancoCalendar } from './TrancoCalendar.mjs'


//
// TrancoQuery
// -----------
// Read-only questions against the local Tranco history (see TrancoStore).
// Every method takes an already open DuckDB connection (dependency
// injection), so the caller decides where the file lives and how much memory
// DuckDB gets. Domains must already be registrable domains in lower case
// (the list ranks registrable domains only); the caller reduces hosts and
// addresses, for example with the Public Suffix List.
//
// Days are YYYY-MM-DD. `from` accepts 'first', `to` and `day` accept 'latest'.
// A day without a list (Tranco skipped it) is answered with the closest
// earlier day that has one; the result names the day used.
//
// The lists hold names with umlauts and other letters in punycode
// (allestörungen.de is xn--allestrungen-9ib.de), so `search` reads such names
// in their Unicode form and also tries the German transliteration of a word.
//

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const SUFFIX_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/
const WORD_PATTERN = /^[\p{L}\p{M}\p{N}-]{2,63}$/u
const WORD_CORE = /[\p{L}\p{N}]/u
const ASCII_FORM = /^[a-z0-9-]+$/
const PUNYCODE_MARK = 'xn--'
const TRANSLITERATION = [ [ 'ä', 'ae' ], [ 'ö', 'oe' ], [ 'ü', 'ue' ], [ 'ß', 'ss' ] ]
const UMLAUTS = [ [ 'ae', 'ä' ], [ 'oe', 'ö' ], [ 'ue', 'ü' ] ]
const INTERVALS = [ 'day', 'week', 'month' ]
const DIRECTIONS = [ 'climbers', 'fallers', 'entered', 'left' ]
const MEASURES = [ 'places', 'ratio' ]
const MAX_POINTS = 1000
const MAX_COMPARE = 10
const MAX_SNAPSHOT = 500
const MAX_LIMIT = 1000
const MAX_OFFSET = 1000000
const LIST_SIZE = 1000000


export class TrancoQuery {
    static async coverage( { connection } ) {
        TrancoQuery.#assertConnection( { connection } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const visible = {
            firstDay: coverage.firstDay,
            lastDay: coverage.lastDay,
            listedDays: coverage.listedDays,
            missingDays: coverage.missingDays,
            providerPeriods: coverage.providerPeriods
        }

        return visible
    }


    static async #load( { connection } ) {
        const { rows } = await TrancoQuery.#read( {
            connection,
            sql: 'SELECT strftime( day, \'%Y-%m-%d\' ) AS day, status, providers FROM days ORDER BY day'
        } )
        const listed = rows.filter( ( row ) => row.status === 'listed' )
        const missing = rows.filter( ( row ) => row.status !== 'listed' ).map( ( row ) => row.day )
        const providerPeriods = listed
            .reduce( ( periods, row ) => {
                const last = periods.length === 0 ? null : periods[ periods.length - 1 ]
                if( last !== null && last.providersKey === row.providers ) {
                    last.to = row.day
                    last.days = last.days + 1
                } else {
                    periods.push( { from: row.day, to: row.day, days: 1, providersKey: row.providers } )
                }

                return periods
            }, [] )
            .map( ( period ) => ( { from: period.from, to: period.to, days: period.days, providers: period.providersKey.split( ',' ) } ) )
        const coverage = {
            firstDay: listed.length === 0 ? null : listed[ 0 ].day,
            lastDay: listed.length === 0 ? null : listed[ listed.length - 1 ].day,
            listedDays: listed.length,
            missingDays: missing,
            providerPeriods,
            listedList: listed.map( ( row ) => row.day )
        }

        return { coverage }
    }


    static async history( { connection, domain, from, to, interval } ) {
        TrancoQuery.#assertConnection( { connection } )
        TrancoQuery.#assertDomain( { domain, name: 'domain' } )
        TrancoQuery.#assertEnum( { value: interval, list: INTERVALS, name: 'interval' } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const range = TrancoQuery.#range( { coverage, from, to } )
        const { ids } = await TrancoQuery.#ids( { connection, domains: [ domain ] } )
        const result = await TrancoQuery.#historyOf( { connection, domain, id: ids.get( domain ), range, interval, coverage } )

        return result
    }


    static async compare( { connection, domains, from, to, interval } ) {
        TrancoQuery.#assertConnection( { connection } )
        TrancoQuery.#assertDomainList( { domains, min: 2, max: MAX_COMPARE } )
        TrancoQuery.#assertEnum( { value: interval, list: INTERVALS, name: 'interval' } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const range = TrancoQuery.#range( { coverage, from, to } )
        const { ids } = await TrancoQuery.#ids( { connection, domains } )
        const histories = await domains
            .reduce( ( promise, domain ) => promise.then( async ( list ) => {
                const item = await TrancoQuery.#historyOf( { connection, domain, id: ids.get( domain ), range, interval, coverage } )
                const next = list.concat( [ item ] )

                return next
            } ), Promise.resolve( [] ) )
        const ordered = histories
            .slice()
            .sort( ( left, right ) => TrancoQuery.#latestRank( { item: left } ) - TrancoQuery.#latestRank( { item: right } ) )
            .map( ( item, index ) => Object.assign( { place: index + 1 }, item ) )
        const result = {
            from: range.from,
            to: range.to,
            interval,
            count: domains.length,
            listedCount: histories.filter( ( item ) => item.listed ).length,
            sources: range.sources,
            domains: ordered
        }

        return result
    }


    // Rank of many domains on one day, optionally against a second day.
    static async snapshot( { connection, domains, day, compareDay } ) {
        TrancoQuery.#assertConnection( { connection } )
        TrancoQuery.#assertDomainList( { domains, min: 1, max: MAX_SNAPSHOT } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const main = TrancoQuery.#pickDay( { coverage, day, name: 'day' } )
        const other = compareDay === undefined || compareDay === null
            ? null
            : TrancoQuery.#pickDay( { coverage, day: compareDay, name: 'compareDay' } )
        const { ids } = await TrancoQuery.#ids( { connection, domains } )
        const known = Array.from( new Set( Array.from( ids.values() ) ) )
        const days = other === null ? [ main.used ] : [ main.used, other.used ]
        const { rows } = known.length === 0
            ? { rows: [] }
            : await TrancoQuery.#read( {
                connection,
                sql: `SELECT domain_id, strftime( day, '%Y-%m-%d' ) AS day, rank FROM daily_ranks
WHERE day IN ( ${days.map( ( item ) => `DATE '${item}'` ).join( ', ' )} ) AND domain_id IN ( ${known.join( ', ' )} )`
            } )
        const rankOf = rows
            .reduce( ( map, row ) => {
                map.set( `${row.domain_id}|${row.day}`, Number( row.rank ) )

                return map
            }, new Map() )
        const results = domains
            .map( ( domain ) => {
                const id = ids.get( domain )
                const rank = id === undefined ? null : TrancoQuery.#orNull( { value: rankOf.get( `${id}|${main.used}` ) } )
                const entry = { domain, rank }
                if( other !== null ) {
                    const previous = id === undefined ? null : TrancoQuery.#orNull( { value: rankOf.get( `${id}|${other.used}` ) } )
                    entry.compareRank = previous
                    entry.placesChange = rank === null || previous === null ? null : previous - rank
                }

                return entry
            } )
            .sort( ( left, right ) => ( left.rank === null ? LIST_SIZE + 1 : left.rank ) - ( right.rank === null ? LIST_SIZE + 1 : right.rank ) )
        const result = {
            day: main.used,
            requestedDay: main.requested,
            compareDay: other === null ? null : other.used,
            requestedCompareDay: other === null ? null : other.requested,
            count: domains.length,
            listedCount: results.filter( ( item ) => item.rank !== null ).length,
            results
        }

        return result
    }


    static async top( { connection, day, suffix, limit, offset } ) {
        TrancoQuery.#assertConnection( { connection } )
        TrancoQuery.#assertSuffix( { suffix } )
        TrancoQuery.#assertPage( { limit, offset } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const picked = TrancoQuery.#pickDay( { coverage, day, name: 'day' } )
        const suffixFilter = TrancoQuery.#suffixClause( { suffix, column: 'd.domain' } )
        const sql = suffixFilter === ''
            ? `WITH t AS ( SELECT domain_id, rank FROM daily_ranks WHERE day = DATE '${picked.used}' ORDER BY rank LIMIT ${limit} OFFSET ${offset} )
SELECT t.rank, d.domain, NULL AS total FROM t JOIN domains d ON d.id = t.domain_id ORDER BY t.rank`
            : `SELECT r.rank, d.domain, count( * ) OVER () AS total FROM daily_ranks r JOIN domains d ON d.id = r.domain_id
WHERE r.day = DATE '${picked.used}' ${suffixFilter}
ORDER BY r.rank LIMIT ${limit} OFFSET ${offset}`
        const { rows } = await TrancoQuery.#read( { connection, sql } )
        const results = rows.map( ( row ) => ( { rank: Number( row.rank ), domain: row.domain } ) )
        const total = suffixFilter === '' ? LIST_SIZE : ( rows.length === 0 ? 0 : Number( rows[ 0 ].total ) )
        const result = { day: picked.used, requestedDay: picked.requested, suffix: suffix === undefined ? null : suffix, total, offset, results }

        return result
    }


    // Domains of one day whose name contains a word, best rank first. The names
    // are searched first (plain names in SQL, punycode names after decoding to
    // Unicode), then the ranks of the matching names on that day are read.
    static async search( { connection, word, day, suffix, limit } ) {
        TrancoQuery.#assertConnection( { connection } )
        const { text } = TrancoQuery.#readWord( { word } )
        TrancoQuery.#assertSuffix( { suffix } )
        TrancoQuery.#assertPage( { limit, offset: 0 } )
        const { coverage } = await TrancoQuery.#load( { connection } )
        const picked = TrancoQuery.#pickDay( { coverage, day, name: 'day' } )
        const { forms } = TrancoQuery.#wordForms( { text } )
        const suffixFilter = TrancoQuery.#suffixClause( { suffix, column: 'domain' } )
        const { rows: encodedRows } = await TrancoQuery.#read( {
            connection,
            sql: `SELECT id, domain FROM domains WHERE contains( domain, '${PUNYCODE_MARK}' ) ${suffixFilter}`
        } )
        const unicodeOf = encodedRows
            .reduce( ( map, row ) => {
                const unicode = domainToUnicode( row.domain )
                map.set( row.domain, { id: Number( row.id ), unicode: unicode === '' ? row.domain : unicode } )

                return map
            }, new Map() )
        const encodedIds = Array.from( unicodeOf.values() )
            .filter( ( entry ) => forms.some( ( item ) => entry.unicode.includes( item.form ) ) )
            .map( ( entry ) => entry.id )
        const plainMatch = forms
            .filter( ( item ) => ASCII_FORM.test( item.form ) )
            .map( ( item ) => `contains( domain, '${item.form}' )` )
        const plainRows = `SELECT id, domain FROM domains WHERE NOT contains( domain, '${PUNYCODE_MARK}' ) AND ( ${plainMatch.length === 0 ? 'FALSE' : plainMatch.join( ' OR ' )} ) ${suffixFilter}`
        const encodedPart = encodedIds.length === 0 ? '' : `\nUNION ALL SELECT id, domain FROM domains WHERE id IN ( ${encodedIds.join( ', ' )} )`
        const { rows } = await TrancoQuery.#read( {
            connection,
            sql: `WITH c AS MATERIALIZED ( ${plainRows}${encodedPart} ),
h AS MATERIALIZED ( SELECT c.domain, r.rank FROM daily_ranks r JOIN c ON c.id = r.domain_id WHERE r.day = DATE '${picked.used}' )
SELECT 'summary' AS kind, NULL AS domain, NULL AS rank, ( SELECT count( * ) FROM c ) AS names, ( SELECT count( * ) FROM h ) AS total
UNION ALL ( SELECT 'hit' AS kind, domain, rank, NULL AS names, NULL AS total FROM h ORDER BY rank LIMIT ${limit} )`
        } )
        const summary = rows.find( ( row ) => row.kind === 'summary' )
        const results = rows
            .filter( ( row ) => row.kind === 'hit' )
            .map( ( row ) => {
                const encoded = unicodeOf.get( row.domain )
                const unicode = encoded === undefined ? row.domain : encoded.unicode
                const matched = forms.find( ( item ) => unicode.includes( item.form ) )
                const item = { rank: Number( row.rank ), domain: row.domain, unicode, matchedForm: matched.form }

                return item
            } )
            .sort( ( left, right ) => left.rank - right.rank )
        const total = Number( summary.total )
        const result = {
            word: text,
            day: picked.used,
            requestedDay: picked.requested,
            suffix: suffix === undefined || suffix === null ? null : suffix,
            searchedForms: forms,
            punycodeNames: encodedRows.length,
            namesInHistory: Number( summary.names ),
            total,
            limit,
            truncated: total > results.length,
            results
        }

        return result
    }


    // The word as typed, its German transliteration (ä -> ae) and the same word
    // with umlauts (ae -> ä, every occurrence), each form once.
    static #wordForms( { text } ) {
        const transliteration = TRANSLITERATION
            .reduce( ( result, [ letter, spelled ] ) => result.split( letter ).join( spelled ), text )
        const umlauts = UMLAUTS
            .reduce( ( result, [ spelled, letter ] ) => result.split( spelled ).join( letter ), text )
        const forms = [ { form: text, kind: 'typed' }, { form: transliteration, kind: 'transliteration' }, { form: umlauts, kind: 'umlauts' } ]
            .filter( ( item, index, list ) => list.findIndex( ( other ) => other.form === item.form ) === index )

        return { forms }
    }


    static #readWord( { word } ) {
        const text = typeof word === 'string' ? word.trim().normalize( 'NFC' ).toLowerCase() : ''
        if( !WORD_PATTERN.test( text ) || !WORD_CORE.test( text ) ) {
            throw new Error( `TRANCO-QUERY-013: word must be 2..63 letters, digits or hyphens without dots, got "${String( word ).slice( 0, 80 )}"` )
        }

        return { text }
    }


    // Biggest moves between two days inside the top `band` places.
    static async movers( { connection, from, to, direction, measure, band, suffix, limit } ) {
        TrancoQuery.#assertConnection( { connection } )
        TrancoQuery.#assertEnum( { value: direction, list: DIRECTIONS, name: 'direction' } )
        TrancoQuery.#assertEnum( { value: measure, list: MEASURES, name: 'measure' } )
        TrancoQuery.#assertSuffix( { suffix } )
        TrancoQuery.#assertPage( { limit, offset: 0 } )
        if( !Number.isInteger( band ) || band < 1 || band > LIST_SIZE ) {
            throw new Error( `TRANCO-QUERY-009: band must be an integer 1..${LIST_SIZE}` )
        }
        const { coverage } = await TrancoQuery.#load( { connection } )
        const first = TrancoQuery.#pickDay( { coverage, day: from, name: 'from' } )
        const last = TrancoQuery.#pickDay( { coverage, day: to, name: 'to' } )
        if( first.used >= last.used ) {
            throw new Error( `TRANCO-QUERY-010: from (${first.used}) must be before to (${last.used})` )
        }
        const gain = measure === 'places' ? 'j.rank_from - j.rank_to' : 'ln( j.rank_from::DOUBLE / j.rank_to )'
        const loss = measure === 'places' ? 'j.rank_to - j.rank_from' : 'ln( j.rank_to::DOUBLE / j.rank_from )'
        const choices = {
            climbers: { where: `j.rank_from IS NOT NULL AND j.rank_to IS NOT NULL AND j.rank_to <= ${band} AND j.rank_to < j.rank_from`, order: `${gain} DESC, j.rank_to` },
            fallers: { where: `j.rank_from IS NOT NULL AND j.rank_to IS NOT NULL AND j.rank_from <= ${band} AND j.rank_to > j.rank_from`, order: `${loss} DESC, j.rank_from` },
            entered: { where: `j.rank_to <= ${band} AND ( j.rank_from IS NULL OR j.rank_from > ${band} )`, order: 'j.rank_to' },
            left: { where: `j.rank_from <= ${band} AND ( j.rank_to IS NULL OR j.rank_to > ${band} )`, order: 'j.rank_from' }
        }
        const { where, order } = choices[ direction ]
        const suffixFilter = TrancoQuery.#suffixClause( { suffix, column: 'd.domain' } )
        const sql = `WITH a AS ( SELECT domain_id, rank FROM daily_ranks WHERE day = DATE '${first.used}' ),
b AS ( SELECT domain_id, rank FROM daily_ranks WHERE day = DATE '${last.used}' ),
j AS ( SELECT coalesce( a.domain_id, b.domain_id ) AS domain_id, a.rank AS rank_from, b.rank AS rank_to FROM a FULL OUTER JOIN b ON a.domain_id = b.domain_id )
SELECT d.domain, j.rank_from, j.rank_to, count( * ) OVER () AS total
FROM j JOIN domains d ON d.id = j.domain_id
WHERE ${where} ${suffixFilter}
ORDER BY ${order}
LIMIT ${limit}`
        const { rows } = await TrancoQuery.#read( { connection, sql } )
        const results = rows
            .map( ( row ) => {
                const rankFrom = TrancoQuery.#orNull( { value: row.rank_from === null ? undefined : Number( row.rank_from ) } )
                const rankTo = TrancoQuery.#orNull( { value: row.rank_to === null ? undefined : Number( row.rank_to ) } )
                const placesChange = rankFrom === null || rankTo === null ? null : rankFrom - rankTo
                const factor = rankFrom === null || rankTo === null ? null : Math.round( ( rankFrom / rankTo ) * 100 ) / 100
                const item = { domain: row.domain, rankFrom, rankTo, placesChange, factor }

                return item
            } )
        const result = {
            from: first.used,
            to: last.used,
            requestedFrom: first.requested,
            requestedTo: last.requested,
            direction,
            measure,
            band,
            suffix: suffix === undefined ? null : suffix,
            total: rows.length === 0 ? 0 : Number( rows[ 0 ].total ),
            sources: TrancoQuery.#sourcesIn( { coverage, from: first.used, to: last.used } ),
            results
        }

        return result
    }


    static async #historyOf( { connection, domain, id, range, interval, coverage } ) {
        const base = { domain, from: range.from, to: range.to, interval, daysInRange: range.listedDays, sources: range.sources }
        if( id === undefined ) {
            return Object.assign( { listed: false, known: false }, base, TrancoQuery.#emptySummary(), { series: [] } )
        }
        const { rows } = await TrancoQuery.#read( {
            connection,
            sql: `SELECT strftime( day, '%Y-%m-%d' ) AS day, rank FROM daily_ranks
WHERE domain_id = ${id} AND day BETWEEN DATE '${range.from}' AND DATE '${range.to}' ORDER BY day`
        } )
        const points = rows.map( ( row ) => ( { day: row.day, rank: Number( row.rank ) } ) )
        if( points.length === 0 ) {
            return Object.assign( { listed: false, known: true }, base, TrancoQuery.#emptySummary(), { series: [] } )
        }
        const { series } = TrancoQuery.#series( { points, interval } )
        const latest = points[ points.length - 1 ]
        const earliest = points[ 0 ]
        const best = points.reduce( ( found, point ) => point.rank < found.rank ? point : found, points[ 0 ] )
        const worst = points.reduce( ( found, point ) => point.rank > found.rank ? point : found, points[ 0 ] )
        const places = earliest.rank - latest.rank
        const summary = {
            latest,
            earliest,
            change: { places, direction: places > 0 ? 'up' : ( places < 0 ? 'down' : 'unchanged' ) },
            best,
            worst,
            daysListed: points.length
        }
        const result = Object.assign( { listed: true, known: true }, base, summary, { series } )

        return result
    }


    static #series( { points, interval } ) {
        const keyOf = ( { day } ) => {
            if( interval === 'day' ) { return day }
            if( interval === 'month' ) { return day.slice( 0, 7 ) }
            const weekday = new Date( `${day}T00:00:00Z` ).getUTCDay()
            const { day: monday } = TrancoCalendar.addDays( { day, count: weekday === 0 ? -6 : 1 - weekday } )

            return monday
        }
        const groups = points
            .reduce( ( map, point ) => {
                const key = keyOf( { day: point.day } )
                const list = map.get( key ) === undefined ? [] : map.get( key )
                list.push( point )
                map.set( key, list )

                return map
            }, new Map() )
        if( groups.size > MAX_POINTS ) {
            throw new Error( `TRANCO-QUERY-008: ${groups.size} points for interval ${interval}, more than ${MAX_POINTS}; use a shorter range or a longer interval` )
        }
        const series = Array.from( groups.entries() )
            .map( ( [ period, list ] ) => {
                const close = list[ list.length - 1 ]
                const entry = interval === 'day'
                    ? { period, rank: close.rank }
                    : {
                        period,
                        rank: close.rank,
                        day: close.day,
                        best: list.reduce( ( value, point ) => Math.min( value, point.rank ), LIST_SIZE ),
                        worst: list.reduce( ( value, point ) => Math.max( value, point.rank ), 0 ),
                        daysListed: list.length
                    }

                return entry
            } )

        return { series }
    }


    static #emptySummary() {
        const summary = { latest: null, earliest: null, change: null, best: null, worst: null, daysListed: 0 }

        return summary
    }


    static #latestRank( { item } ) {
        const rank = item.listed ? item.latest.rank : LIST_SIZE + 1

        return rank
    }


    static #range( { coverage, from, to } ) {
        if( coverage.lastDay === null ) {
            throw new Error( 'TRANCO-QUERY-007: the database holds no list yet' )
        }
        const start = from === 'first' ? coverage.firstDay : from
        const end = to === 'latest' ? coverage.lastDay : to
        TrancoQuery.#assertDay( { value: start, name: 'from' } )
        TrancoQuery.#assertDay( { value: end, name: 'to' } )
        if( start > end ) {
            throw new Error( `TRANCO-QUERY-010: from (${start}) must not be after to (${end})` )
        }
        const listedDays = coverage.listedList.filter( ( day ) => day >= start && day <= end ).length
        const range = { from: start, to: end, listedDays, sources: TrancoQuery.#sourcesIn( { coverage, from: start, to: end } ) }

        return range
    }


    static #sourcesIn( { coverage, from, to } ) {
        const sources = coverage.providerPeriods
            .filter( ( period ) => period.to >= from && period.from <= to )
            .map( ( period ) => ( {
                from: period.from < from ? from : period.from,
                to: period.to > to ? to : period.to,
                providers: period.providers
            } ) )

        return sources
    }


    static #pickDay( { coverage, day, name } ) {
        if( coverage.lastDay === null ) {
            throw new Error( 'TRANCO-QUERY-007: the database holds no list yet' )
        }
        const requested = day === 'latest' ? coverage.lastDay : day
        TrancoQuery.#assertDay( { value: requested, name } )
        if( requested < coverage.firstDay || requested > coverage.lastDay ) {
            throw new Error( `TRANCO-QUERY-011: ${name} ${requested} is outside the stored lists (${coverage.firstDay} .. ${coverage.lastDay})` )
        }
        const missing = new Set( coverage.missingDays )
        const steps = Array.from( { length: 31 }, ( _, index ) => TrancoCalendar.addDays( { day: requested, count: -index } ).day )
        const used = steps.find( ( candidate ) => candidate >= coverage.firstDay && !missing.has( candidate ) )
        if( used === undefined ) {
            throw new Error( `TRANCO-QUERY-011: no list within 31 days before ${name} ${requested}` )
        }

        return { requested, used }
    }


    static async #ids( { connection, domains } ) {
        const literals = Array.from( new Set( domains ) ).map( ( domain ) => `'${domain}'` )
        const { rows } = await TrancoQuery.#read( {
            connection,
            sql: `SELECT id, domain FROM domains WHERE domain IN ( ${literals.join( ', ' )} )`
        } )
        const ids = rows
            .reduce( ( map, row ) => {
                map.set( row.domain, Number( row.id ) )

                return map
            }, new Map() )

        return { ids }
    }


    static #suffixClause( { suffix, column } ) {
        if( suffix === undefined || suffix === null ) { return '' }
        const clause = `AND ${column} LIKE '%.${suffix}'`

        return clause
    }


    static #orNull( { value } ) {
        const result = value === undefined ? null : value

        return result
    }


    static #assertConnection( { connection } ) {
        if( connection === undefined || connection === null || typeof connection.runAndReadAll !== 'function' ) {
            throw new Error( 'TRANCO-QUERY-001: connection must be an open DuckDB connection' )
        }
    }


    static #assertDomain( { domain, name } ) {
        if( typeof domain !== 'string' || domain.length > 253 || !DOMAIN_PATTERN.test( domain ) ) {
            throw new Error( `TRANCO-QUERY-002: ${name} must be a registrable domain in lower case, got "${String( domain ).slice( 0, 80 )}"` )
        }
    }


    static #assertDomainList( { domains, min, max } ) {
        if( !Array.isArray( domains ) || domains.length < min || domains.length > max ) {
            throw new Error( `TRANCO-QUERY-003: domains must be a list of ${min}..${max} domains` )
        }
        domains
            .forEach( ( domain, index ) => TrancoQuery.#assertDomain( { domain, name: `domains[${index}]` } ) )
    }


    static #assertEnum( { value, list, name } ) {
        if( !list.includes( value ) ) {
            throw new Error( `TRANCO-QUERY-004: ${name} must be one of ${list.join( ', ' )}, got "${value}"` )
        }
    }


    static #assertSuffix( { suffix } ) {
        if( suffix === undefined || suffix === null ) { return }
        if( typeof suffix !== 'string' || suffix.length > 63 || !SUFFIX_PATTERN.test( suffix ) ) {
            throw new Error( `TRANCO-QUERY-005: suffix must be a domain ending without dots at the edges like "de" or "co.uk", got "${String( suffix ).slice( 0, 80 )}"` )
        }
    }


    static #assertPage( { limit, offset } ) {
        if( !Number.isInteger( limit ) || limit < 1 || limit > MAX_LIMIT ) {
            throw new Error( `TRANCO-QUERY-006: limit must be an integer 1..${MAX_LIMIT}` )
        }
        if( !Number.isInteger( offset ) || offset < 0 || offset > MAX_OFFSET ) {
            throw new Error( `TRANCO-QUERY-006: offset must be an integer 0..${MAX_OFFSET}` )
        }
    }


    static #assertDay( { value, name } ) {
        if( !TrancoCalendar.isDay( { value } ).valid ) {
            throw new Error( `TRANCO-QUERY-012: ${name} must be YYYY-MM-DD${name === 'from' ? ' or first' : ' or latest'}, got "${value}"` )
        }
    }


    static async #read( { connection, sql } ) {
        const reader = await connection.runAndReadAll( sql )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }
}
