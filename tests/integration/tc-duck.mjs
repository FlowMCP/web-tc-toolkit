// Integration test against a real DuckDB (not part of the unit tests, needs @duckdb/node-api).
//
//   TRANCO_DUCK_MODULE=<path to @duckdb/node-api lib/index.js> npm run test:duck
//
// Builds synthetic daily lists for 2019-02-18 .. 2019-03-31 in two rounds:
// round 1 has February (complete, archived) and three March days (recent),
// round 2 adds the rest of March, which moves March into the archive. Every
// stored day is compared with its raw list in both directions.

import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { TrancoCalendar, TrancoDownloader, TrancoHealth, TrancoQuery, TrancoStore } from '../../src/index.mjs'


const duckModule = process.env[ 'TRANCO_DUCK_MODULE' ]
if( duckModule === undefined || duckModule.length === 0 ) {
    throw new Error( 'TRANCO_DUCK_MODULE must point to @duckdb/node-api lib/index.js' )
}
const { DuckDBInstance } = await import( duckModule )
const home = join( import.meta.dirname, '..', '..', '.test-home', 'integration', `${Date.now()}` )
const rawDir = join( home, 'raw' )
const SIZE = 60

// Domain n has rank n on the first day; every day two neighbours swap and one
// newcomer replaces the last place, so names, ids and ranks all move. Place 59
// holds a name with an umlaut in punycode (allestörungen.de).
const listOf = ( { dayIndex } ) => {
    const names = Array.from( { length: SIZE }, ( _, index ) => index === SIZE - 2 ? 'xn--allestrungen-9ib.de' : `site${index + 1}.de` )
    const swapped = names
        .map( ( name, index ) => {
            const pair = ( dayIndex % ( SIZE - 2 ) )
            if( index === pair ) { return names[ pair + 1 ] }
            if( index === pair + 1 ) { return names[ pair ] }

            return name
        } )
    swapped[ SIZE - 1 ] = `new${dayIndex}.com`
    const lines = swapped.map( ( name, index ) => `${index + 1},${name}` )

    return { text: `${lines.join( '\n' )}\n` }
}

const writeDays = ( { days, firstIndex } ) => {
    days
        .forEach( ( day, offset ) => {
            const paths = TrancoDownloader.paths( { rawDir, day } )
            mkdirSync( paths.folder, { recursive: true } )
            const providers = day < '2019-03-10' ? [ 'alexa', 'umbrella' ] : [ 'alexa', 'umbrella', 'majestic' ]
            if( day === '2019-03-20' ) {
                writeFileSync( paths.info, JSON.stringify( { day, status: 'unavailable', checkedAt: '2026-12-14T00:00:00Z', listId: null } ) )

                return
            }
            const { text } = listOf( { dayIndex: firstIndex + offset } )
            writeFileSync( paths.list, gzipSync( Buffer.from( text ) ) )
            writeFileSync( paths.info, JSON.stringify( { day, status: 'listed', listId: `T${offset}`, providers, startDate: day, endDate: day, createdOn: `${day}T22:00:00`, rows: SIZE } ) )
        } )
}

const open = async ( { file } ) => {
    const instance = await DuckDBInstance.create( file )
    const connection = await instance.connect()
    await connection.run( "SET threads = 1; SET memory_limit = '512MB'" )
    await connection.run( `ATTACH '${join( home, 'stage.duckdb' )}' AS stage` )

    return { instance, connection }
}

const close = ( { instance, connection } ) => {
    connection.closeSync()
    instance.closeSync()
}

const compareWithRaw = async ( { connection, day } ) => {
    const { list } = TrancoDownloader.paths( { rawDir, day } )
    const raw = `read_csv( '${list}', header = false, auto_detect = false, delim = ',', columns = { 'rank': 'INTEGER', 'domain': 'VARCHAR' } )`
    const stored = `( SELECT rank, domain FROM ranked WHERE day = DATE '${day}' )`
    const reader = await connection.runAndReadAll( `SELECT ( SELECT count( * ) FROM ( SELECT * FROM ${raw} EXCEPT ALL SELECT * FROM ${stored} ) ) AS a, ( SELECT count( * ) FROM ( SELECT * FROM ${stored} EXCEPT ALL SELECT * FROM ${raw} ) ) AS b` )
    const [ row ] = reader.getRowObjectsJson()
    assert.equal( `${row.a}/${row.b}`, '0/0', `day ${day} differs from its raw list` )
}

const file = join( home, 'tc-ranks.duckdb' )
mkdirSync( home, { recursive: true } )
const february = TrancoCalendar.daysOfMonth( { month: '2019-02' } ).days
const march = TrancoCalendar.daysOfMonth( { month: '2019-03' } ).days
const steps = []
const nowIso = () => '2026-12-14T12:00:00.000Z'

// Round 1: February complete, March 1..3.
writeDays( { days: february.concat( march.slice( 0, 3 ) ), firstIndex: 0 } )
const first = await open( { file } )
const round1 = await TrancoStore.update( { connection: first.connection, stageCatalog: 'stage', entries: TrancoDownloader.entries( { rawDir } ).entries, nowIso, onStep: ( step ) => steps.push( step ) } )
assert.deepEqual( round1.plan.archived, [ '2019-02' ] )
assert.deepEqual( round1.plan.recent, [ '2019-03' ] )
assert.equal( round1.meta.listedDays, '14' )
await compareWithRaw( { connection: first.connection, day: '2019-02-18' } )
await compareWithRaw( { connection: first.connection, day: '2019-03-03' } )
close( first )

// Round 2: the rest of March (the 20th without a list) moves March into the archive.
writeDays( { days: march.slice( 3 ), firstIndex: february.length + 3 } )
const second = await open( { file } )
const round2 = await TrancoStore.update( { connection: second.connection, stageCatalog: 'stage', entries: TrancoDownloader.entries( { rawDir } ).entries, nowIso, onStep: ( step ) => steps.push( step ) } )
assert.deepEqual( round2.plan.archived, [ '2019-03' ] )
assert.deepEqual( round2.plan.recent, [] )
assert.equal( round2.plan.rebuiltRecent, true )
assert.equal( round2.meta.listedDays, '41' )
assert.equal( round2.meta.missingDays, '1' )
await [ '2019-02-18', '2019-02-28', '2019-03-01', '2019-03-19', '2019-03-31' ]
    .reduce( ( promise, day ) => promise.then( () => compareWithRaw( { connection: second.connection, day } ) ), Promise.resolve() )
const counts = await second.connection.runAndReadAll( 'SELECT ( SELECT count( * ) FROM ranks ) AS archived, ( SELECT count( * ) FROM ranks_recent ) AS recent, ( SELECT count( * ) FROM domains ) AS names, ( SELECT count( DISTINCT domain ) FROM domains ) AS distinct_names' )
const [ count ] = counts.getRowObjectsJson()
assert.equal( Number( count.archived ), 41 * SIZE )
assert.equal( Number( count.recent ), 0 )
assert.equal( count.names, count.distinct_names, 'every name is stored once' )

// Queries.
const history = await TrancoQuery.history( { connection: second.connection, domain: 'site3.de', from: 'first', to: 'latest', interval: 'week' } )
assert.equal( history.listed, true )
assert.equal( history.daysInRange, 41 )
assert.equal( history.sources.length, 2 )
const compare = await TrancoQuery.compare( { connection: second.connection, domains: [ 'site10.de', 'site2.de', 'nothere.de' ], from: '2019-03-01', to: 'latest', interval: 'month' } )
assert.deepEqual( compare.domains.map( ( item ) => item.domain ), [ 'site2.de', 'site10.de', 'nothere.de' ] )
const snapshot = await TrancoQuery.snapshot( { connection: second.connection, domains: [ 'site1.de', 'new40.com' ], day: '2019-03-20', compareDay: '2019-02-18' } )
assert.equal( snapshot.day, '2019-03-19' )
assert.equal( snapshot.results[ 0 ].domain, 'site1.de' )
const top = await TrancoQuery.top( { connection: second.connection, day: 'latest', suffix: 'com', limit: 5, offset: 0 } )
assert.equal( top.total, 1 )
assert.equal( top.results[ 0 ].rank, SIZE )
const entered = await TrancoQuery.movers( { connection: second.connection, from: '2019-02-18', to: 'latest', direction: 'entered', measure: 'places', band: SIZE, limit: 10 } )
assert.equal( entered.results[ 0 ].domain.startsWith( 'new' ), true )
const umlaut = await TrancoQuery.search( { connection: second.connection, word: 'Störungen', day: 'latest', limit: 5 } )
assert.deepEqual( umlaut.searchedForms.map( ( item ) => item.form ), [ 'störungen', 'stoerungen' ] )
assert.equal( umlaut.total, 1 )
assert.deepEqual( umlaut.results.map( ( item ) => `${item.domain}|${item.unicode}` ), [ 'xn--allestrungen-9ib.de|allestörungen.de' ] )
const sites = await TrancoQuery.search( { connection: second.connection, word: 'site1', day: 'latest', suffix: 'de', limit: 3 } )
assert.equal( sites.namesInHistory, 11 )
assert.equal( sites.total, 11 )
assert.equal( sites.truncated, true )
assert.equal( sites.results.length, 3 )
assert.deepEqual( sites.results.map( ( item ) => item.rank ), sites.results.map( ( item ) => item.rank ).slice().sort( ( left, right ) => left - right ) )
const nothing = await TrancoQuery.search( { connection: second.connection, word: 'nirgends', day: '2019-02-18', limit: 5 } )
assert.equal( `${nothing.total}/${nothing.namesInHistory}/${nothing.results.length}`, '0/0/0' )
close( second )

// Health on the real file.
const report = await TrancoHealth.check( { DuckDBInstance, file, staleAfterDays: 30, nowMs: Date.parse( '2019-04-02T00:00:00Z' ) } )
assert.equal( report.status, 'green' )
assert.equal( report.lastDay, '2019-03-31' )
assert.equal( report.providerPeriods.length, 2 )

console.log( `tranco-duck OK: ${steps.length} steps, ${count.names} names, ${count.archived} rows` )
