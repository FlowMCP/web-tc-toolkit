import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'


//
// TrancoHealth
// ------------
// Preflight for the local Tranco history: is the file there, can DuckDB open
// it (it cannot while an update writes it), is it complete and how old is the
// newest list? It never throws for the state of the file; a problem is a
// successful red report with a `situation` the caller turns into its own
// message. Reports carry the file name only, never the full path.
//
// situation: null | 'directoryMissing' | 'fileMissing' | 'unreadable' | 'incomplete' | 'empty'
// warnings:  [] | [ 'stale' ]
//

const DAY_MS = 86400000
const REQUIRED_META = [ 'formatVersion', 'firstDay', 'lastDay', 'listedDays', 'missingDays', 'rows', 'domains', 'updatedAt' ]


export class TrancoHealth {
    static async check( { DuckDBInstance, file, staleAfterDays, nowMs } ) {
        if( DuckDBInstance === undefined || DuckDBInstance === null || typeof DuckDBInstance.create !== 'function' ) {
            throw new Error( 'TRANCO-HEALTH-001: DuckDBInstance must be the DuckDBInstance class of @duckdb/node-api' )
        }
        if( typeof file !== 'string' || file.length === 0 ) {
            throw new Error( 'TRANCO-HEALTH-002: file must be the path of the Tranco database' )
        }
        if( !Number.isInteger( staleAfterDays ) || staleAfterDays < 1 ) {
            throw new Error( 'TRANCO-HEALTH-003: staleAfterDays must be an integer >= 1' )
        }
        if( typeof nowMs !== 'number' || !Number.isFinite( nowMs ) ) {
            throw new Error( 'TRANCO-HEALTH-004: nowMs must be a timestamp in milliseconds' )
        }

        const name = basename( file )
        if( !TrancoHealth.#exists( { path: dirname( file ) } ) ) {
            return TrancoHealth.#red( { name, situation: 'directoryMissing', detail: null } )
        }
        if( !TrancoHealth.#exists( { path: file } ) ) {
            return TrancoHealth.#red( { name, situation: 'fileMissing', detail: null } )
        }
        const opened = await DuckDBInstance.create( file, { access_mode: 'READ_ONLY' } )
            .then( async ( instance ) => {
                const connection = await instance.connect()

                return { instance, connection }
            } )
            .catch( ( error ) => ( { openError: error.message } ) )
        if( opened.openError !== undefined ) {
            return TrancoHealth.#red( { name, situation: 'unreadable', detail: opened.openError } )
        }
        const read = await TrancoHealth.#readMeta( { connection: opened.connection } )
            .catch( ( error ) => ( { readError: error.message } ) )
        TrancoHealth.#close( { opened } )
        if( read.readError !== undefined ) {
            return TrancoHealth.#red( { name, situation: 'incomplete', detail: read.readError } )
        }
        const { meta, providerPeriods } = read
        const missing = REQUIRED_META.filter( ( key ) => meta[ key ] === undefined )
        if( missing.length > 0 ) {
            return TrancoHealth.#red( { name, situation: 'incomplete', detail: `meta lacks ${missing.join( ', ' )}` } )
        }
        if( meta.lastDay === '' ) {
            return TrancoHealth.#red( { name, situation: 'empty', detail: 'no list loaded yet' } )
        }

        const dataAgeDays = Math.floor( ( nowMs - Date.parse( `${meta.lastDay}T22:00:00Z` ) ) / DAY_MS )
        const warnings = dataAgeDays > staleAfterDays ? [ 'stale' ] : []
        const report = {
            status: 'green',
            situation: null,
            warnings,
            file: name,
            firstDay: meta.firstDay,
            lastDay: meta.lastDay,
            listedDays: Number( meta.listedDays ),
            missingDays: Number( meta.missingDays ),
            domains: Number( meta.domains ),
            rows: Number( meta.rows ),
            updatedAt: meta.updatedAt,
            dataAgeDays,
            staleAfterDays,
            providerPeriods,
            detail: null
        }

        return report
    }


    static async #readMeta( { connection } ) {
        const metaReader = await connection.runAndReadAll( 'SELECT key, value FROM meta' )
        const meta = metaReader
            .getRowObjectsJson()
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )
        const periodReader = await connection.runAndReadAll( `SELECT providers, strftime( min( day ), '%Y-%m-%d' ) AS first_day, strftime( max( day ), '%Y-%m-%d' ) AS last_day, count( * ) AS days
FROM days WHERE status = 'listed' GROUP BY providers ORDER BY min( day )` )
        const providerPeriods = periodReader
            .getRowObjectsJson()
            .map( ( row ) => ( { from: row.first_day, to: row.last_day, days: Number( row.days ), providers: String( row.providers ).split( ',' ) } ) )
        await connection.runAndReadAll( 'SELECT domain_id FROM daily_ranks LIMIT 1' )

        return { meta, providerPeriods }
    }


    static #close( { opened } ) {
        try {
            opened.connection.closeSync()
            opened.instance.closeSync()
        } catch( error ) {
            // Closing a read-only handle cannot lose data; the report stays valid.
        }
    }


    static #red( { name, situation, detail } ) {
        const report = {
            status: 'red',
            situation,
            warnings: [],
            file: name,
            firstDay: null,
            lastDay: null,
            listedDays: null,
            missingDays: null,
            domains: null,
            rows: null,
            updatedAt: null,
            dataAgeDays: null,
            staleAfterDays: null,
            providerPeriods: [],
            detail
        }

        return report
    }


    static #exists( { path } ) {
        try {
            statSync( path )
            return true
        } catch( error ) {
            return false
        }
    }
}
