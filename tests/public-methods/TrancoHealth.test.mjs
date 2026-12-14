import { describe, it, before } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TrancoHealth } from '../../src/tranco/TrancoHealth.mjs'


const home = join( import.meta.dirname, '..', '..', '.test-home', 'health' )
const file = join( home, 'tc-ranks.duckdb' )
const NOW = Date.parse( '2026-12-14T12:00:00Z' )
const META = [
    { key: 'formatVersion', value: '1' }, { key: 'firstDay', value: '2019-02-18' }, { key: 'lastDay', value: '2026-12-13' },
    { key: 'listedDays', value: '2856' }, { key: 'missingDays', value: '4' }, { key: 'rows', value: '2856000000' },
    { key: 'domains', value: '58000000' }, { key: 'updatedAt', value: '2026-12-14T03:00:00Z' }
]
const PERIODS = [
    { providers: 'alexa,umbrella,majestic,quantcast', first_day: '2019-02-18', last_day: '2020-07-31', days: '530' },
    { providers: 'crux,farsight,majestic,radar,umbrella', first_day: '2023-01-01', last_day: '2026-12-13', days: '1443' }
]

const fakeDuck = ( { meta = META, openError = null, readError = null, closeError = false } = {} ) => ( {
    create: async () => {
        if( openError !== null ) { throw new Error( openError ) }
        const connection = {
            runAndReadAll: async ( sql ) => {
                if( readError !== null ) { throw new Error( readError ) }
                const rows = /FROM meta/.test( sql ) ? meta : ( /GROUP BY providers/.test( sql ) ? PERIODS : [ { domain_id: 1 } ] )

                return { getRowObjectsJson: () => rows }
            },
            closeSync: () => { if( closeError ) { throw new Error( 'close' ) } }
        }

        return { connect: async () => connection, closeSync: () => {} }
    }
} )


describe( 'TrancoHealth.check', () => {
    before( () => {
        mkdirSync( home, { recursive: true } )
        writeFileSync( file, 'placeholder' )
    } )

    it( 'is green with days, counts and provider periods', async () => {
        const report = await TrancoHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 7, nowMs: NOW } )
        assert.equal( report.status, 'green' )
        assert.equal( report.file, 'tc-ranks.duckdb' )
        assert.equal( report.lastDay, '2026-12-13' )
        assert.equal( report.dataAgeDays, 0 )
        assert.equal( report.listedDays, 2856 )
        assert.equal( report.missingDays, 4 )
        assert.deepEqual( report.providerPeriods[ 0 ], { from: '2019-02-18', to: '2020-07-31', days: 530, providers: [ 'alexa', 'umbrella', 'majestic', 'quantcast' ] } )
        assert.deepEqual( report.warnings, [] )
    } )

    it( 'warns when the newest list is older than the threshold', async () => {
        const report = await TrancoHealth.check( { DuckDBInstance: fakeDuck( { closeError: true } ), file, staleAfterDays: 1, nowMs: NOW + 5 * 86400000 } )
        assert.deepEqual( report.warnings, [ 'stale' ] )
    } )

    it( 'reports a missing folder and a missing file by name only', async () => {
        const noDir = await TrancoHealth.check( { DuckDBInstance: fakeDuck(), file: join( home, 'gone', 'x.duckdb' ), staleAfterDays: 7, nowMs: NOW } )
        assert.equal( noDir.situation, 'directoryMissing' )
        assert.equal( noDir.file, 'x.duckdb' )
        const noFile = await TrancoHealth.check( { DuckDBInstance: fakeDuck(), file: join( home, 'absent.duckdb' ), staleAfterDays: 7, nowMs: NOW } )
        assert.equal( noFile.situation, 'fileMissing' )
        assert.equal( noFile.status, 'red' )
    } )

    it( 'reports a locked or broken file, missing meta and an empty history', async () => {
        const locked = await TrancoHealth.check( { DuckDBInstance: fakeDuck( { openError: 'Could not set lock on file' } ), file, staleAfterDays: 7, nowMs: NOW } )
        assert.equal( locked.situation, 'unreadable' )
        assert.match( locked.detail, /lock/ )
        const broken = await TrancoHealth.check( { DuckDBInstance: fakeDuck( { readError: 'no table meta' } ), file, staleAfterDays: 7, nowMs: NOW } )
        assert.equal( broken.situation, 'incomplete' )
        const partial = await TrancoHealth.check( { DuckDBInstance: fakeDuck( { meta: META.slice( 0, 3 ) } ), file, staleAfterDays: 7, nowMs: NOW } )
        assert.match( partial.detail, /meta lacks listedDays/ )
        const empty = await TrancoHealth.check( { DuckDBInstance: fakeDuck( { meta: META.map( ( row ) => row.key === 'lastDay' ? { key: 'lastDay', value: '' } : row ) } ), file, staleAfterDays: 7, nowMs: NOW } )
        assert.equal( empty.situation, 'empty' )
    } )

    it( 'checks its arguments', async () => {
        await assert.rejects( () => TrancoHealth.check( { DuckDBInstance: {}, file, staleAfterDays: 7, nowMs: NOW } ), /TRANCO-HEALTH-001/ )
        await assert.rejects( () => TrancoHealth.check( { DuckDBInstance: fakeDuck(), file: '', staleAfterDays: 7, nowMs: NOW } ), /TRANCO-HEALTH-002/ )
        await assert.rejects( () => TrancoHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 0, nowMs: NOW } ), /TRANCO-HEALTH-003/ )
        await assert.rejects( () => TrancoHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 7, nowMs: 'now' } ), /TRANCO-HEALTH-004/ )
    } )
} )
