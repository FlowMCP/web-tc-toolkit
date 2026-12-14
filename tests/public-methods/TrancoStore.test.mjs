import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { TrancoCalendar } from '../../src/tranco/TrancoCalendar.mjs'
import { TrancoStore } from '../../src/tranco/TrancoStore.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const ROWS = 1000
const listed = ( { day } ) => ( {
    day,
    status: 'listed',
    listId: `L${day.replaceAll( '-', '' )}`,
    providers: [ 'crux', 'radar' ],
    startDate: '2026-10-01',
    endDate: day,
    createdOn: `${day}T22:00:02`,
    rows: ROWS,
    file: `/raw/${day.slice( 0, 4 )}/${day}.csv.gz`
} )
const unavailable = ( { day } ) => ( { day, status: 'unavailable', checkedAt: '2026-12-14T00:00:00Z', listId: null } )
const month = ( { name, skip = [], missing = [] } ) => {
    const { days } = TrancoCalendar.daysOfMonth( { month: name } )
    const entries = days
        .filter( ( day ) => !skip.includes( day ) )
        .map( ( day ) => missing.includes( day ) ? unavailable( { day } ) : listed( { day } ) )

    return entries
}
const daysIn = ( { sql } ) => {
    const days = Array.from( sql.matchAll( /(\d{4}-\d{2}-\d{2})\.csv\.gz/g ) ).map( ( match ) => match[ 1 ] )

    return days
}
// A connection that answers like a database where every staged list is right.
const storeConnection = ( { loaded = [], written = null, wrongDay = null } = {} ) => {
    const state = { staged: [] }
    const rules = [
        [ /AS day, part FROM days/, loaded ],
        [ /GROUP BY day$/, () => state.staged.map( ( day ) => ( { day, n: day === wrongDay ? ROWS - 1 : ROWS, lo: 1, hi: ROWS } ) ) ],
        [ /SELECT count\( \* \) AS n FROM stage\.rows/, () => [ { n: String( state.staged.length * ROWS ) } ] ],
        [ /SELECT count\( \* \) AS n FROM ranks/, () => [ { n: String( written === null ? state.staged.length * ROWS : written ) } ] ],
        [ /AS first_day/, [ { first_day: '2026-11-01', last_day: '2026-12-03', listed_days: '33', missing_days: '0', row_count: '33000', domain_count: '1200' } ] ]
    ]
    const connection = createFakeConnection( { rules } )
    const run = connection.run
    connection.run = async ( sql ) => {
        if( /CREATE OR REPLACE TABLE stage\.rows/.test( sql ) ) { state.staged = daysIn( { sql } ) }

        return run( sql )
    }

    return connection
}
const options = ( { connection, entries, steps = [] } ) => ( {
    connection,
    stageCatalog: 'stage',
    entries,
    nowIso: () => '2026-12-14T12:00:00.000Z',
    onStep: ( step ) => steps.push( step )
} )


describe( 'TrancoStore.plan', () => {
    it( 'archives a complete month and keeps the running month recent', () => {
        const entries = month( { name: '2026-11' } ).concat( month( { name: '2026-12' } ).slice( 0, 3 ) )
        const plan = TrancoStore.plan( { entries, loadedDays: [] } )
        assert.deepEqual( plan.archive.map( ( item ) => item.month ), [ '2026-11' ] )
        assert.equal( plan.archive[ 0 ].listed.length, 30 )
        assert.deepEqual( plan.recent.months, [ '2026-12' ] )
        assert.equal( plan.recent.rebuild, true )
        assert.equal( plan.recent.entries.length, 3 )
        assert.deepEqual( plan.gaps, [] )
    } )

    it( 'does nothing when everything is loaded', () => {
        const entries = month( { name: '2026-11' } ).concat( month( { name: '2026-12' } ).slice( 0, 3 ) )
        const loadedDays = entries.map( ( entry ) => ( { day: entry.day, part: entry.day < '2026-12-01' ? 'archive' : 'recent' } ) )
        const plan = TrancoStore.plan( { entries, loadedDays } )
        assert.deepEqual( plan.archive, [] )
        assert.deepEqual( plan.done, [ '2026-11' ] )
        assert.equal( plan.recent.rebuild, false )
    } )

    it( 'counts unavailable days as known and reports a month with a download gap', () => {
        const entries = month( { name: '2026-10', skip: [ '2026-10-15' ] } )
            .concat( month( { name: '2026-11', missing: [ '2026-11-04' ] } ) )
            .concat( month( { name: '2026-12' } ).slice( 0, 2 ) )
        const plan = TrancoStore.plan( { entries, loadedDays: [] } )
        assert.deepEqual( plan.archive.map( ( item ) => item.month ), [ '2026-11' ] )
        assert.equal( plan.archive[ 0 ].listed.length, 29 )
        assert.equal( plan.archive[ 0 ].known.length, 30 )
        assert.deepEqual( plan.recent.months, [ '2026-10', '2026-12' ] )
        assert.deepEqual( plan.gaps, [ { month: '2026-10', missingDays: [ '2026-10-15' ] } ] )
    } )

    it( 'refuses broken entries', () => {
        assert.throws( () => TrancoStore.plan( { entries: null, loadedDays: [] } ), /TRANCO-STORE-002: entries must be an array/ )
        assert.throws( () => TrancoStore.plan( { entries: [ { day: '2026-1-1', status: 'listed' } ], loadedDays: [] } ), /day must be YYYY-MM-DD/ )
        assert.throws( () => TrancoStore.plan( { entries: [ { day: '2026-11-01', status: 'gone' } ], loadedDays: [] } ), /status must be one of/ )
        assert.throws( () => TrancoStore.plan( { entries: [ { day: '2026-11-01', status: 'listed' } ], loadedDays: [] } ), /lacks file, rows or providers/ )
        assert.throws( () => TrancoStore.plan( { entries: [ listed( { day: '2026-11-01' } ), listed( { day: '2026-11-01' } ) ], loadedDays: [] } ), /appears twice/ )
        assert.throws( () => TrancoStore.plan( { entries: [], loadedDays: null } ), /TRANCO-STORE-003/ )
    } )
} )


describe( 'TrancoStore.update', () => {
    it( 'archives a month sorted by domain and day, rebuilds the recent part and writes meta', async () => {
        const connection = storeConnection()
        const steps = []
        const entries = month( { name: '2026-11' } ).concat( month( { name: '2026-12' } ).slice( 0, 3 ) )
        const result = await TrancoStore.update( options( { connection, entries, steps } ) )
        assert.deepEqual( result.plan.archived, [ '2026-11' ] )
        assert.deepEqual( result.plan.recent, [ '2026-12' ] )
        assert.equal( result.meta.listedDays, '33' )
        assert.equal( result.meta.missingDays, '0' )
        assert.equal( result.meta.updatedAt, '2026-12-14T12:00:00.000Z' )
        const sqls = connection.statements.map( ( statement ) => statement.sql )
        assert.ok( sqls.some( ( sql ) => /^INSERT INTO ranks SELECT .* ORDER BY m\.id, r\.day$/s.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => /^CREATE OR REPLACE TABLE ranks_recent AS SELECT .* ORDER BY m\.id, r\.day$/s.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => /^INSERT INTO domains SELECT id, domain FROM stage\.fresh ORDER BY domain$/.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => /DELETE FROM days WHERE day BETWEEN DATE '2026-11-01' AND DATE '2026-11-30'/.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => /DROP TABLE IF EXISTS stage\.fresh/.test( sql ) ) )
        assert.equal( sqls.filter( ( sql ) => sql === 'COMMIT' ).length, 3 )
        assert.deepEqual( steps.map( ( step ) => step.label ), [ 'plan', 'archive 2026-11', 'recent', 'meta' ] )
    } )

    it( 'writes day rows for a month without any list and empties the recent part', async () => {
        const connection = storeConnection( { loaded: [ { day: '2026-12-01', part: 'recent' } ] } )
        const entries = month( { name: '2026-11', missing: TrancoCalendar.daysOfMonth( { month: '2026-11' } ).days } )
            .concat( [ unavailable( { day: '2026-12-01' } ) ] )
        const result = await TrancoStore.update( options( { connection, entries } ) )
        assert.deepEqual( result.plan.archived, [ '2026-11' ] )
        assert.equal( result.plan.rebuiltRecent, true )
        const sqls = connection.statements.map( ( statement ) => statement.sql )
        assert.ok( sqls.includes( 'CREATE OR REPLACE TABLE ranks_recent ( domain_id INTEGER, day DATE, rank INTEGER )' ) )
        assert.equal( sqls.some( ( sql ) => /stage\.rows AS/.test( sql ) ), false )
        assert.ok( sqls.some( ( sql ) => /INSERT INTO days VALUES \( DATE '2026-12-01', 'unavailable', NULL/.test( sql ) ) )
    } )

    it( 'rolls a month back when the written rows do not match', async () => {
        const connection = storeConnection( { written: 5 } )
        await assert.rejects( () => TrancoStore.update( options( { connection, entries: month( { name: '2026-11' } ) } ) ), /TRANCO-STORE-006: archive 2026-11 wrote 5 rows, expected 30000; rolled back/ )
        assert.ok( connection.statements.some( ( statement ) => statement.sql === 'ROLLBACK' ) )
    } )

    it( 'refuses raw lists that do not match their .json', async () => {
        const connection = storeConnection( { wrongDay: '2026-11-07' } )
        await assert.rejects( () => TrancoStore.update( options( { connection, entries: month( { name: '2026-11' } ) } ) ), /TRANCO-STORE-005: .*2026-11-07/ )
    } )

    it( 'checks connection, scratch database and callbacks', async () => {
        const connection = storeConnection()
        await assert.rejects( () => TrancoStore.update( Object.assign( options( { connection, entries: [] } ), { connection: {} } ) ), /TRANCO-STORE-001/ )
        await assert.rejects( () => TrancoStore.update( Object.assign( options( { connection, entries: [] } ), { stageCatalog: 'x; DROP' } ) ), /TRANCO-STORE-004/ )
        await assert.rejects( () => TrancoStore.update( Object.assign( options( { connection, entries: [] } ), { onStep: null } ) ), /TRANCO-STORE-001: nowIso and onStep/ )
        await assert.rejects( () => TrancoStore.loadedDays( { connection: null } ), /TRANCO-STORE-001/ )
        await assert.rejects( () => TrancoStore.writeMeta( { connection: null, nowIso: () => '' } ), /TRANCO-STORE-001/ )
    } )

    it( 'creates the tables and views once', async () => {
        const connection = createFakeConnection()
        const { prepared } = await TrancoStore.prepare( { connection } )
        assert.equal( prepared, true )
        const sqls = connection.statements.map( ( statement ) => statement.sql )
        assert.ok( sqls.includes( 'CREATE TABLE IF NOT EXISTS ranks ( domain_id INTEGER, day DATE, rank INTEGER )' ) )
        assert.ok( sqls.some( ( sql ) => /CREATE OR REPLACE VIEW daily_ranks AS/.test( sql ) ) )
    } )
} )
