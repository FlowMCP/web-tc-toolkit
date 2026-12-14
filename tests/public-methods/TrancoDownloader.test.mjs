import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { TrancoDownloader } from '../../src/tranco/TrancoDownloader.mjs'


const runId = `${Date.now()}-${process.pid}`
const home = join( import.meta.dirname, '..', '..', '.test-home', 'downloader', runId )
const folder = ( { name } ) => {
    const path = join( home, name )
    mkdirSync( path, { recursive: true } )

    return path
}
const CSV = '1,google.com\n2,example.org\n3,beispiel.de\n'
const info = ( { id, day, failed = false } ) => ( {
    list_id: id,
    available: true,
    failed,
    download: `https://tranco-list.eu/download/${id}/1000000`,
    created_on: `${day}T22:00:02.123456`,
    configuration: { startDate: '2026-10-02', endDate: day, providers: [ 'crux', 'radar' ], combinationMethod: 'dowdall', listPrefix: '1000000' }
} )
const json = ( { body, status = 200 } ) => new Response( JSON.stringify( body ), { status, headers: { 'content-type': 'application/json' } } )

// Answers by URL: /lists/date/<YYYYMMDD> and /download/<id>/1000000.
const fakeFetch = ( { answers } ) => {
    const calls = []
    const fetchImpl = async ( url ) => {
        calls.push( url )
        const key = Object.keys( answers ).find( ( part ) => url.includes( part ) )
        if( key === undefined ) { return new Response( 'not found', { status: 404 } ) }
        const answer = answers[ key ]
        const next = Array.isArray( answer ) ? answer.shift() : answer
        if( next instanceof Error ) { throw next }

        return typeof next === 'function' ? next() : next
    }

    return { fetchImpl, calls }
}
const common = ( { fetchImpl, rawDir } ) => ( {
    fetchImpl,
    rawDir,
    gapMs: 0,
    retries: 2,
    retryDelayMs: 0,
    userAgent: 'test-agent',
    timeoutMs: 5000,
    sleep: async () => {},
    onDay: () => {},
    nowIso: () => '2026-12-14T00:00:00.000Z'
} )


describe( 'TrancoDownloader.paths and readInfo', () => {
    it( 'puts a day into its year folder', () => {
        const paths = TrancoDownloader.paths( { rawDir: '/raw', day: '2019-02-18' } )
        assert.equal( paths.list, join( '/raw', '2019', '2019-02-18.csv.gz' ) )
        assert.equal( paths.info, join( '/raw', '2019', '2019-02-18.json' ) )
    } )

    it( 'refuses a wrong day or an empty folder name', () => {
        assert.throws( () => TrancoDownloader.paths( { rawDir: '/raw', day: '2019-2-18' } ), /TRANCO-DOWNLOAD-002/ )
        assert.throws( () => TrancoDownloader.paths( { rawDir: '', day: '2019-02-18' } ), /TRANCO-DOWNLOAD-001/ )
    } )

    it( 'reports a day without .json as not found', () => {
        assert.deepEqual( TrancoDownloader.readInfo( { rawDir: folder( { name: 'empty' } ), day: '2026-01-01' } ), { found: false, record: null } )
    } )
} )


describe( 'TrancoDownloader.fetchInfo', () => {
    it( 'reads a listed day', async () => {
        const { fetchImpl, calls } = fakeFetch( { answers: { '20261101': json( { body: info( { id: 'AB12', day: '2026-11-01' } ) } ) } } )
        const { status, info: read } = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2026-11-01', userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( status, 'listed' )
        assert.equal( read.listId, 'AB12' )
        assert.equal( read.listDay, '2026-11-01' )
        assert.deepEqual( read.providers, [ 'crux', 'radar' ] )
        assert.equal( read.download, 'https://tranco-list.eu/download/AB12/1000000' )
        assert.match( calls[ 0 ], /\/20261101\?subdomains=false$/ )
    } )

    it( 'takes the day from the end of the window, not from the creation time', async () => {
        const late = Object.assign( info( { id: 'PZVJ', day: '2019-02-22' } ), { created_on: '2019-02-23T05:20:10.501248' } )
        const noWindow = { list_id: 'OLD', available: true, failed: false, created_on: '2019-03-01T22:00:00' }
        const { fetchImpl } = fakeFetch( { answers: { '20190222': json( { body: late } ), '20190301': json( { body: noWindow } ) } } )
        const read = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-02-22', userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( read.info.listDay, '2019-02-22' )
        const fallback = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-03-01', userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( fallback.info.listDay, '2019-03-01' )
    } )

    it( 'asks for the latest list by keyword', async () => {
        const { fetchImpl, calls } = fakeFetch( { answers: { 'latest': json( { body: info( { id: 'ZZ', day: '2026-12-13' } ) } ) } } )
        const { info: read } = await TrancoDownloader.fetchInfo( { fetchImpl, day: 'latest', userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( read.listDay, '2026-12-13' )
        assert.match( calls[ 0 ], /\/latest\?/ )
    } )

    it( 'tells unavailable and failed lists apart', async () => {
        const { fetchImpl } = fakeFetch( { answers: {
            '20190217': json( { body: { available: false }, status: 404 } ),
            '20190219': json( { body: { available: false } } ),
            '20190220': json( { body: Object.assign( info( { id: 'F1', day: '2019-02-20' } ), { failed: true } ) } ),
            '20190221': json( { body: { list_id: 'NOCONF', available: true, failed: false } } )
        } } )
        const missing = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-02-17', userAgent: 'x', timeoutMs: 1000 } )
        const notAvailable = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-02-19', userAgent: 'x', timeoutMs: 1000 } )
        const failed = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-02-20', userAgent: 'x', timeoutMs: 1000 } )
        const bare = await TrancoDownloader.fetchInfo( { fetchImpl, day: '2019-02-21', userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( missing.status, 'unavailable' )
        assert.equal( notAvailable.status, 'unavailable' )
        assert.equal( failed.status, 'failed' )
        assert.equal( bare.info.listDay, null )
        assert.deepEqual( bare.info.providers, [] )
    } )

    it( 'throws on an error status with the status attached', async () => {
        const { fetchImpl } = fakeFetch( { answers: { '20261101': new Response( 'busy', { status: 503 } ) } } )
        await assert.rejects( () => TrancoDownloader.fetchInfo( { fetchImpl, day: '2026-11-01', userAgent: 'x', timeoutMs: 1000 } ), ( error ) => error.httpStatus === 503 && /TRANCO-DOWNLOAD-003/.test( error.message ) )
        await assert.rejects( () => TrancoDownloader.fetchInfo( { fetchImpl: null, day: '2026-11-01', userAgent: 'x', timeoutMs: 1000 } ), /TRANCO-DOWNLOAD-001/ )
    } )
} )


describe( 'TrancoDownloader.fetchList', () => {
    it( 'writes the list gzipped and counts its lines', async () => {
        const target = join( folder( { name: 'list' } ), '2026-11-01.csv.gz' )
        const { fetchImpl } = fakeFetch( { answers: { 'download': new Response( CSV ) } } )
        const counts = await TrancoDownloader.fetchList( { fetchImpl, url: 'https://tranco-list.eu/download/AB/1000000', target, userAgent: 'x', timeoutMs: 1000 } )
        assert.equal( counts.rows, 3 )
        assert.equal( counts.bytes, CSV.length )
        assert.equal( gunzipSync( readFileSync( target ) ).toString( 'utf8' ), CSV )
        assert.equal( existsSync( `${target}.part` ), false )
    } )

    it( 'refuses a page that is not a list and an error status', async () => {
        const target = join( folder( { name: 'bad' } ), '2026-11-01.csv.gz' )
        const html = fakeFetch( { answers: { 'download': new Response( '<html>busy</html>\n' ) } } )
        await assert.rejects( () => TrancoDownloader.fetchList( { fetchImpl: html.fetchImpl, url: 'https://x/download/A/1', target, userAgent: 'x', timeoutMs: 1000 } ), /TRANCO-DOWNLOAD-005/ )
        const denied = fakeFetch( { answers: { 'download': new Response( 'no', { status: 403 } ) } } )
        await assert.rejects( () => TrancoDownloader.fetchList( { fetchImpl: denied.fetchImpl, url: 'https://x/download/A/1', target, userAgent: 'x', timeoutMs: 1000 } ), /TRANCO-DOWNLOAD-004/ )
    } )
} )


describe( 'TrancoDownloader.run and entries', () => {
    it( 'fetches open days, retries a busy answer and resumes without asking again', async () => {
        const rawDir = folder( { name: 'run' } )
        const seen = []
        const { fetchImpl, calls } = fakeFetch( { answers: {
            '20261101': json( { body: info( { id: 'D1', day: '2026-11-01' } ) } ),
            '20261102': json( { body: { available: false }, status: 404 } ),
            '20261103': [ new Response( 'slow down', { status: 429 } ), new Error( 'socket hang up' ), json( { body: info( { id: 'D3', day: '2026-11-03' } ) } ) ],
            'download/D1': () => new Response( CSV ),
            'download/D3': () => new Response( CSV )
        } } )
        const options = Object.assign( common( { fetchImpl, rawDir } ), { from: '2026-11-01', to: '2026-11-03', onDay: ( { day, status } ) => seen.push( `${day}:${status}` ) } )
        const result = await TrancoDownloader.run( options )
        assert.deepEqual( result, { requested: 3, skipped: 0, fetched: { listed: 2, unavailable: 1, failed: 0 } } )
        assert.deepEqual( seen, [ '2026-11-01:listed', '2026-11-02:unavailable', '2026-11-03:listed' ] )
        const again = await TrancoDownloader.run( options )
        assert.equal( again.skipped, 3 )
        // day 1: info + list, day 2: info, day 3: three info attempts + list; the second run asks nothing
        assert.equal( calls.length, 7 )

        const { entries } = TrancoDownloader.entries( { rawDir } )
        assert.deepEqual( entries.map( ( entry ) => `${entry.day}:${entry.status}` ), [ '2026-11-01:listed', '2026-11-02:unavailable', '2026-11-03:listed' ] )
        assert.equal( entries[ 0 ].rows, 3 )
        assert.equal( entries[ 0 ].file, join( rawDir, '2026', '2026-11-01.csv.gz' ) )
        assert.equal( entries[ 1 ].file, undefined )
    } )

    it( 'stops when Tranco answers the list of another day', async () => {
        const rawDir = folder( { name: 'otherday' } )
        const { fetchImpl } = fakeFetch( { answers: { '20261105': json( { body: info( { id: 'X', day: '2026-11-04' } ) } ) } } )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( common( { fetchImpl, rawDir } ), { from: '2026-11-05', to: '2026-11-05' } ) ), /TRANCO-DOWNLOAD-006/ )
    } )

    it( 'gives up after the retries and at once on a refusal', async () => {
        const busy = fakeFetch( { answers: { '20261106': () => new Response( 'busy', { status: 502 } ) } } )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( common( { fetchImpl: busy.fetchImpl, rawDir: folder( { name: 'busy' } ) } ), { from: '2026-11-06', to: '2026-11-06' } ) ), /TRANCO-DOWNLOAD-007: info 2026-11-06 failed after 3 attempt/ )
        const denied = fakeFetch( { answers: { '20261107': () => new Response( 'no', { status: 403 } ) } } )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( common( { fetchImpl: denied.fetchImpl, rawDir: folder( { name: 'denied' } ) } ), { from: '2026-11-07', to: '2026-11-07' } ) ), /failed after 1 attempt/ )
    } )

    it( 'checks its settings', async () => {
        const { fetchImpl } = fakeFetch( { answers: {} } )
        const base = Object.assign( common( { fetchImpl, rawDir: folder( { name: 'settings' } ) } ), { from: '2026-11-01', to: '2026-11-01' } )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( {}, base, { gapMs: -1 } ) ), /gapMs must be an integer/ )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( {}, base, { sleep: null } ) ), /must be functions/ )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( {}, base, { userAgent: '' } ) ), /userAgent must be/ )
        await assert.rejects( () => TrancoDownloader.run( Object.assign( {}, base, { fetchImpl: 'x' } ) ), /fetchImpl must be/ )
    } )

    it( 'refuses a missing raw folder and a listed day without its list', () => {
        assert.throws( () => TrancoDownloader.entries( { rawDir: join( home, 'absent' ) } ), /TRANCO-DOWNLOAD-008/ )
        const rawDir = folder( { name: 'broken' } )
        mkdirSync( join( rawDir, '2026' ), { recursive: true } )
        writeFileSync( join( rawDir, '2026', '2026-11-01.json' ), JSON.stringify( { day: '2026-11-01', status: 'listed', rows: 3 } ) )
        assert.throws( () => TrancoDownloader.entries( { rawDir } ), /TRANCO-DOWNLOAD-009/ )
    } )
} )
