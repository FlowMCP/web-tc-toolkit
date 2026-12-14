import { TrancoCalendar } from './TrancoCalendar.mjs'


//
// TrancoStore
// -----------
// Builds and extends one DuckDB file with the full history of the daily
// Tranco lists. Every domain name is stored once; a day costs only numbers.
//
//   domains       ( id, domain )            every name once; ids in order of first appearance
//   ranks         ( domain_id, day, rank )  finished months, each month sorted by domain_id, day
//   ranks_recent  ( domain_id, day, rank )  days of months that are not finished yet, same order
//   days          ( day, status, list_id, providers, ... , part )   one row per known day
//   meta          ( key, value )
//   daily_ranks   view: ranks UNION ALL ranks_recent
//   ranked        view: daily_ranks with the domain name
//
// Why this order: inside a month the rows of one domain sit next to each
// other, so the history of a domain reads one small block per month, and a day
// reads one month. A finished month is written once and never touched again;
// the unfinished month is rebuilt from the raw files on every update. That
// keeps updates cheap and the file growing by about one month at a time.
//
// The caller opens the database, attaches a scratch database as stageCatalog
// and hands in the raw entries (one per day, see TrancoDownloader).
//

const FORMAT_VERSION = '1'
const SOURCE = 'https://tranco-list.eu'
const KEY_BASE_DAY = '2019-01-01'
const KEY_FACTOR = 10000000
const STATUSES = [ 'listed', 'unavailable', 'failed' ]
const STAGE_TABLES = [ 'rows', 'names', 'known', 'fresh' ]


export class TrancoStore {
    static async prepare( { connection } ) {
        TrancoStore.#assertConnection( { connection } )
        const statements = [
            'CREATE TABLE IF NOT EXISTS meta ( key VARCHAR, value VARCHAR )',
            'CREATE TABLE IF NOT EXISTS days ( day DATE, status VARCHAR, list_id VARCHAR, providers VARCHAR, start_date DATE, end_date DATE, created_on VARCHAR, row_count INTEGER, part VARCHAR )',
            'CREATE TABLE IF NOT EXISTS domains ( id INTEGER, domain VARCHAR )',
            'CREATE TABLE IF NOT EXISTS ranks ( domain_id INTEGER, day DATE, rank INTEGER )',
            'CREATE TABLE IF NOT EXISTS ranks_recent ( domain_id INTEGER, day DATE, rank INTEGER )',
            'CREATE OR REPLACE VIEW daily_ranks AS SELECT domain_id, day, rank FROM ranks UNION ALL SELECT domain_id, day, rank FROM ranks_recent',
            'CREATE OR REPLACE VIEW ranked AS SELECT r.day, r.rank, d.domain, r.domain_id FROM daily_ranks r JOIN domains d ON d.id = r.domain_id'
        ]
        await TrancoStore.#runAll( { connection, statements } )

        return { prepared: true }
    }


    // Decides per month: archive (all calendar days known, not archived yet),
    // recent (month not complete) or nothing to do.
    static plan( { entries, loadedDays } ) {
        TrancoStore.#assertEntries( { entries } )
        if( !Array.isArray( loadedDays ) ) {
            throw new Error( 'TRANCO-STORE-003: loadedDays must be an array of { day, part }' )
        }
        const entryByDay = new Map( entries.map( ( entry ) => [ entry.day, entry ] ) )
        const partByDay = new Map( loadedDays.map( ( row ) => [ row.day, row.part ] ) )
        const months = Array.from( new Set( entries.map( ( entry ) => entry.day.slice( 0, 7 ) ) ) ).sort()

        const decided = months
            .map( ( month ) => {
                const { days: calendar } = TrancoCalendar.daysOfMonth( { month } )
                const known = calendar.filter( ( day ) => entryByDay.has( day ) )
                const listed = known
                    .map( ( day ) => entryByDay.get( day ) )
                    .filter( ( entry ) => entry.status === 'listed' )
                const complete = known.length === calendar.length
                const archived = calendar.every( ( day ) => !entryByDay.has( day ) || partByDay.has( day ) )
                    && listed.every( ( entry ) => partByDay.get( entry.day ) === 'archive' )
                const missingDays = calendar.filter( ( day ) => !entryByDay.has( day ) )
                const kind = complete ? ( archived ? 'done' : 'archive' ) : 'recent'
                const record = { month, kind, listed, known: known.map( ( day ) => entryByDay.get( day ) ), missingDays }

                return record
            } )
        const archive = decided.filter( ( item ) => item.kind === 'archive' )
        const recentMonths = decided.filter( ( item ) => item.kind === 'recent' )
        const recentEntries = recentMonths.flatMap( ( item ) => item.listed )
        const wantedRecent = recentEntries.map( ( entry ) => entry.day ).sort()
        const haveRecent = loadedDays
            .filter( ( row ) => row.part === 'recent' )
            .map( ( row ) => row.day )
            .sort()
        const rebuildRecent = wantedRecent.join( ',' ) !== haveRecent.join( ',' )
        // A month before the newest unfinished month that is still incomplete has a download gap.
        const newestRecent = recentMonths.length === 0 ? null : recentMonths[ recentMonths.length - 1 ].month
        const gaps = recentMonths
            .filter( ( item ) => item.month !== newestRecent )
            .map( ( item ) => ( { month: item.month, missingDays: item.missingDays } ) )

        return {
            archive,
            recent: { rebuild: rebuildRecent, entries: recentEntries, months: recentMonths.map( ( item ) => item.month ) },
            gaps,
            done: decided.filter( ( item ) => item.kind === 'done' ).map( ( item ) => item.month )
        }
    }


    static async loadedDays( { connection } ) {
        TrancoStore.#assertConnection( { connection } )
        const { rows } = await TrancoStore.#read( { connection, sql: 'SELECT strftime( day, \'%Y-%m-%d\' ) AS day, part FROM days' } )

        return { loadedDays: rows }
    }


    // Loads every planned month, rebuilds the unfinished part and writes meta.
    static async update( { connection, stageCatalog, entries, nowIso, onStep } ) {
        TrancoStore.#assertConnection( { connection } )
        TrancoStore.#assertCatalog( { stageCatalog } )
        if( typeof nowIso !== 'function' || typeof onStep !== 'function' ) {
            throw new Error( 'TRANCO-STORE-001: nowIso and onStep must be functions' )
        }
        await TrancoStore.prepare( { connection } )
        const { loadedDays } = await TrancoStore.loadedDays( { connection } )
        const plan = TrancoStore.plan( { entries, loadedDays } )
        onStep( { label: 'plan', detail: `archive ${plan.archive.length} month(s), recent ${plan.recent.months.join( ',' ) || '-'} (rebuild ${plan.recent.rebuild}), gaps ${plan.gaps.length}` } )

        await plan.archive
            .reduce( ( promise, item ) => promise.then( async () => {
                const started = Date.now()
                const { rows } = await TrancoStore.#loadPart( { connection, stageCatalog, entries: item.listed, known: item.known, target: 'archive', month: item.month } )
                onStep( { label: `archive ${item.month}`, detail: `${item.listed.length} lists, ${rows} rows`, seconds: Math.round( ( Date.now() - started ) / 1000 ) } )
            } ), Promise.resolve() )

        if( plan.recent.rebuild ) {
            const started = Date.now()
            const known = entries.filter( ( entry ) => plan.recent.months.includes( entry.day.slice( 0, 7 ) ) )
            const { rows } = await TrancoStore.#loadPart( { connection, stageCatalog, entries: plan.recent.entries, known, target: 'recent', month: null } )
            onStep( { label: 'recent', detail: `${plan.recent.entries.length} lists, ${rows} rows`, seconds: Math.round( ( Date.now() - started ) / 1000 ) } )
        }
        await TrancoStore.#dropStage( { connection, stageCatalog } )
        const { meta } = await TrancoStore.writeMeta( { connection, nowIso } )
        onStep( { label: 'meta', detail: JSON.stringify( meta ) } )

        return { plan: { archived: plan.archive.map( ( item ) => item.month ), recent: plan.recent.months, rebuiltRecent: plan.recent.rebuild, gaps: plan.gaps }, meta }
    }


    static async writeMeta( { connection, nowIso } ) {
        TrancoStore.#assertConnection( { connection } )
        const { rows } = await TrancoStore.#read( {
            connection,
            sql: `SELECT strftime( min( day ) FILTER ( WHERE status = 'listed' ), '%Y-%m-%d' ) AS first_day,
    strftime( max( day ) FILTER ( WHERE status = 'listed' ), '%Y-%m-%d' ) AS last_day,
    count( * ) FILTER ( WHERE status = 'listed' ) AS listed_days,
    count( * ) FILTER ( WHERE status <> 'listed' ) AS missing_days,
    coalesce( sum( row_count ) FILTER ( WHERE status = 'listed' ), 0 ) AS row_count,
    ( SELECT count( * ) FROM domains ) AS domain_count
FROM days`
        } )
        const [ row ] = rows
        const meta = {
            formatVersion: FORMAT_VERSION,
            source: SOURCE,
            firstDay: row.first_day === null ? '' : String( row.first_day ),
            lastDay: row.last_day === null ? '' : String( row.last_day ),
            listedDays: String( row.listed_days ),
            missingDays: String( row.missing_days ),
            rows: String( row.row_count ),
            domains: String( row.domain_count ),
            updatedAt: nowIso()
        }
        const values = Object.entries( meta )
            .map( ( [ key, value ] ) => `( ${TrancoStore.#literal( { value: key } )}, ${TrancoStore.#literal( { value } )} )` )
            .join( ', ' )
        await TrancoStore.#runAll( { connection, statements: [
            'BEGIN TRANSACTION',
            'DELETE FROM meta',
            `INSERT INTO meta VALUES ${values}`,
            'COMMIT'
        ] } )

        return { meta }
    }


    static async #loadPart( { connection, stageCatalog, entries, known, target, month } ) {
        const stage = stageCatalog
        const files = entries.map( ( entry ) => TrancoStore.#literal( { value: entry.file } ) )
        const statements = files.length === 0
            ? []
            : [
                `CREATE OR REPLACE TABLE ${stage}.rows AS
SELECT CAST( regexp_extract( filename, '(\\d{4}-\\d{2}-\\d{2})\\.csv\\.gz$', 1 ) AS DATE ) AS day, rank, domain
FROM read_csv( [ ${files.join( ', ' )} ], header = false, auto_detect = false, delim = ',', columns = { 'rank': 'INTEGER', 'domain': 'VARCHAR' }, filename = true )`,
                `CREATE OR REPLACE TABLE ${stage}.names AS
SELECT domain, min( date_diff( 'day', DATE '${KEY_BASE_DAY}', day ) * ${KEY_FACTOR} + rank ) AS first_key
FROM ${stage}.rows GROUP BY domain`,
                `CREATE OR REPLACE TABLE ${stage}.known AS
SELECT id, domain FROM domains WHERE domain IN ( SELECT domain FROM ${stage}.names )`,
                `CREATE OR REPLACE TABLE ${stage}.fresh AS
SELECT CAST( ( SELECT coalesce( max( id ), 0 ) FROM domains ) + row_number() OVER ( ORDER BY n.first_key, n.domain ) AS INTEGER ) AS id, n.domain
FROM ${stage}.names n ANTI JOIN ${stage}.known k ON k.domain = n.domain`
            ]
        await TrancoStore.#runAll( { connection, statements } )
        await TrancoStore.#checkDays( { connection, stage, entries } )

        const { rows: counted } = files.length === 0
            ? { rows: [ { n: 0 } ] }
            : await TrancoStore.#read( { connection, sql: `SELECT count( * ) AS n FROM ${stage}.rows` } )
        const expected = Number( counted[ 0 ].n )
        const mapping = `( SELECT id, domain FROM ${stage}.known UNION ALL SELECT id, domain FROM ${stage}.fresh )`
        const select = `SELECT m.id AS domain_id, r.day, r.rank FROM ${stage}.rows r JOIN ${mapping} m ON m.domain = r.domain ORDER BY m.id, r.day`
        const dayValues = known
            .map( ( entry ) => TrancoStore.#dayValues( { entry, part: entry.status === 'listed' ? target : null } ) )
            .join( ', ' )
        const { first, last } = month === null ? { first: null, last: null } : TrancoCalendar.daysOfMonth( { month } )
        const writeRows = files.length === 0
            ? ( target === 'recent' ? [ 'CREATE OR REPLACE TABLE ranks_recent ( domain_id INTEGER, day DATE, rank INTEGER )' ] : [] )
            : [
                `INSERT INTO domains SELECT id, domain FROM ${stage}.fresh ORDER BY domain`,
                target === 'archive' ? `INSERT INTO ranks ${select}` : `CREATE OR REPLACE TABLE ranks_recent AS ${select}`
            ]
        const clearDays = target === 'archive'
            ? `DELETE FROM days WHERE day BETWEEN DATE '${first}' AND DATE '${last}'`
            : `DELETE FROM days WHERE part = 'recent' OR ( part IS NULL AND day IN ( ${known.length === 0 ? 'NULL' : known.map( ( entry ) => `DATE '${entry.day}'` ).join( ', ' )} ) )`
        await TrancoStore.#runAll( { connection, statements: [ 'BEGIN TRANSACTION' ].concat( writeRows ) } )
        const check = files.length === 0
            ? { written: 0 }
            : await TrancoStore.#read( {
                connection,
                sql: target === 'archive'
                    ? `SELECT count( * ) AS n FROM ranks WHERE day BETWEEN DATE '${first}' AND DATE '${last}'`
                    : 'SELECT count( * ) AS n FROM ranks_recent'
            } ).then( ( { rows } ) => ( { written: Number( rows[ 0 ].n ) } ) )
        if( check.written !== expected ) {
            await connection.run( 'ROLLBACK' )
            throw new Error( `TRANCO-STORE-006: ${target} ${month === null ? '' : month} wrote ${check.written} rows, expected ${expected}; rolled back` )
        }
        const dayStatements = [ clearDays ].concat( dayValues.length === 0 ? [] : [ `INSERT INTO days VALUES ${dayValues}` ] )
        await TrancoStore.#runAll( { connection, statements: dayStatements.concat( [ 'COMMIT', 'CHECKPOINT' ] ) } )

        return { rows: expected }
    }


    // Each staged day must have exactly the rows its .json reported, ranks 1..n.
    static async #checkDays( { connection, stage, entries } ) {
        if( entries.length === 0 ) { return { checked: 0 } }
        const { rows } = await TrancoStore.#read( {
            connection,
            sql: `SELECT strftime( day, '%Y-%m-%d' ) AS day, count( * ) AS n, min( rank ) AS lo, max( rank ) AS hi FROM ${stage}.rows GROUP BY day`
        } )
        const byDay = new Map( rows.map( ( row ) => [ row.day, row ] ) )
        const wrong = entries
            .filter( ( entry ) => {
                const row = byDay.get( entry.day )
                const ok = row !== undefined && Number( row.n ) === entry.rows && Number( row.lo ) === 1 && Number( row.hi ) === entry.rows

                return !ok
            } )
            .map( ( entry ) => entry.day )
        if( wrong.length > 0 ) {
            throw new Error( `TRANCO-STORE-005: raw lists do not match their .json (rows or ranks 1..n): ${wrong.slice( 0, 10 ).join( ', ' )}` )
        }

        return { checked: entries.length }
    }


    static #dayValues( { entry, part } ) {
        const date = ( value ) => value === null || value === undefined ? 'NULL' : `DATE ${TrancoStore.#literal( { value } )}`
        const listed = entry.status === 'listed'
        const parts = [
            `DATE '${entry.day}'`,
            TrancoStore.#literal( { value: entry.status } ),
            TrancoStore.#literal( { value: entry.listId === undefined ? null : entry.listId } ),
            TrancoStore.#literal( { value: listed ? entry.providers.join( ',' ) : null } ),
            listed ? date( entry.startDate ) : 'NULL',
            listed ? date( entry.endDate ) : 'NULL',
            TrancoStore.#literal( { value: listed ? entry.createdOn : null } ),
            listed ? String( entry.rows ) : 'NULL',
            TrancoStore.#literal( { value: part } )
        ]

        return `( ${parts.join( ', ' )} )`
    }


    static async #dropStage( { connection, stageCatalog } ) {
        const statements = STAGE_TABLES.map( ( table ) => `DROP TABLE IF EXISTS ${stageCatalog}.${table}` )
        await TrancoStore.#runAll( { connection, statements } )
    }


    static #assertEntries( { entries } ) {
        if( !Array.isArray( entries ) ) {
            throw new Error( 'TRANCO-STORE-002: entries must be an array' )
        }
        const seen = new Set()
        entries
            .forEach( ( entry, index ) => {
                const where = `entries[${index}]`
                if( entry === null || typeof entry !== 'object' || !TrancoCalendar.isDay( { value: entry.day } ).valid ) {
                    throw new Error( `TRANCO-STORE-002: ${where}.day must be YYYY-MM-DD` )
                }
                if( !STATUSES.includes( entry.status ) ) {
                    throw new Error( `TRANCO-STORE-002: ${where}.status must be one of ${STATUSES.join( ', ' )}` )
                }
                if( entry.status === 'listed' && ( typeof entry.file !== 'string' || !Number.isInteger( entry.rows ) || entry.rows < 1 || !Array.isArray( entry.providers ) ) ) {
                    throw new Error( `TRANCO-STORE-002: ${where} is listed but lacks file, rows or providers` )
                }
                if( seen.has( entry.day ) ) {
                    throw new Error( `TRANCO-STORE-002: ${where}.day ${entry.day} appears twice` )
                }
                seen.add( entry.day )
            } )
    }


    static #assertConnection( { connection } ) {
        if( connection === undefined || connection === null || typeof connection.run !== 'function' || typeof connection.runAndReadAll !== 'function' ) {
            throw new Error( 'TRANCO-STORE-001: connection must be an open DuckDB connection' )
        }
    }


    static #assertCatalog( { stageCatalog } ) {
        if( typeof stageCatalog !== 'string' || !/^[a-z_][a-z0-9_]*$/.test( stageCatalog ) ) {
            throw new Error( 'TRANCO-STORE-004: stageCatalog must be the name of an attached database (letters, digits, _)' )
        }
    }


    static #literal( { value } ) {
        if( value === null || value === undefined ) { return 'NULL' }
        const text = `'${String( value ).replaceAll( '\'', '\'\'' )}'`

        return text
    }


    static async #runAll( { connection, statements } ) {
        await statements
            .reduce( ( promise, sql ) => promise.then( () => connection.run( sql ) ), Promise.resolve() )
    }


    static async #read( { connection, sql } ) {
        const reader = await connection.runAndReadAll( sql )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }
}
