// Load every downloaded Tranco list into the local DuckDB file (see src/tranco/TrancoStore.mjs).
//
// Usage (every value comes from the environment and is required):
//   TRANCO_DUCK_MODULE     absolute path to the @duckdb/node-api entry file (lib/index.js)
//   TRANCO_RAW_DIR         raw folder written by scripts/download-lists.mjs
//   TRANCO_DB              the database file on the local disk, e.g. ~/.flowmcp/data/tc/tc-ranks.duckdb
//   TRANCO_STAGE           scratch database file on the drive, e.g. <drive>/data/tc/work/stage.duckdb
//   TRANCO_TEMP            DuckDB spill folder, e.g. <drive>/data/tc/work/tmp
//   TRANCO_MEMORY_LIMIT    DuckDB memory_limit, e.g. 1GB
//   TRANCO_THREADS         DuckDB threads, e.g. 1
//
//   taskpolicy -c background nice -n 19 node scripts/update-db.mjs
//
// The update works in place and month by month: a finished month is written
// in one transaction, so a stopped run loses at most the month it was on and
// the next run continues there. While it runs, the file is locked for readers.
// Exit codes: 0 done, 1 error (the message starts with a TRANCO- code).

import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { TrancoDownloader } from '../src/tranco/TrancoDownloader.mjs'
import { TrancoStore } from '../src/tranco/TrancoStore.mjs'


const log = ( { text } ) => {
    console.log( `${new Date().toISOString()} ${text}` )
}


const readSettings = () => {
    const names = [ 'TRANCO_DUCK_MODULE', 'TRANCO_RAW_DIR', 'TRANCO_DB', 'TRANCO_STAGE', 'TRANCO_TEMP', 'TRANCO_MEMORY_LIMIT', 'TRANCO_THREADS' ]
    const settings = names
        .reduce( ( map, name ) => {
            const value = process.env[ name ]
            if( value === undefined || value.length === 0 ) {
                throw new Error( `TRANCO-SCRIPT-001: environment variable ${name} is required` )
            }
            map[ name ] = value

            return map
        }, {} )
    if( !/^\d+(\.\d+)?\s?(MB|GB)$/i.test( settings[ 'TRANCO_MEMORY_LIMIT' ] ) ) {
        throw new Error( `TRANCO-SCRIPT-002: TRANCO_MEMORY_LIMIT must look like 1GB or 800MB, got "${settings[ 'TRANCO_MEMORY_LIMIT' ]}"` )
    }
    if( !/^[1-9]\d*$/.test( settings[ 'TRANCO_THREADS' ] ) ) {
        throw new Error( `TRANCO-SCRIPT-002: TRANCO_THREADS must be a whole number >= 1, got "${settings[ 'TRANCO_THREADS' ]}"` )
    }

    return { settings }
}


const quote = ( { text } ) => `'${text.replaceAll( '\'', '\'\'' )}'`


const main = async () => {
    const { settings } = readSettings()
    const target = settings[ 'TRANCO_DB' ]
    const stage = settings[ 'TRANCO_STAGE' ]
    const temp = settings[ 'TRANCO_TEMP' ]
    const folders = [ dirname( target ), dirname( stage ), temp ]
    folders
        .filter( ( dir ) => !existsSync( dir ) )
        .forEach( ( dir ) => mkdirSync( dir, { recursive: true } ) )

    const { entries } = TrancoDownloader.entries( { rawDir: settings[ 'TRANCO_RAW_DIR' ] } )
    log( { text: `START ${entries.length} raw day(s), database ${target}${existsSync( target ) ? ` (${Math.round( statSync( target ).size / 1e6 )} MB)` : ' (new)'}` } )

    const { DuckDBInstance } = await import( settings[ 'TRANCO_DUCK_MODULE' ] )
    const instance = await DuckDBInstance.create( target )
    const connection = await instance.connect()
    const setup = [
        `SET memory_limit = '${settings[ 'TRANCO_MEMORY_LIMIT' ]}'`,
        `SET threads = ${Number( settings[ 'TRANCO_THREADS' ] )}`,
        `SET temp_directory = ${quote( { text: temp } )}`,
        'SET preserve_insertion_order = true',
        `ATTACH ${quote( { text: stage } )} AS stage`
    ]
    await setup.reduce( ( promise, sql ) => promise.then( () => connection.run( sql ) ), Promise.resolve() )

    const onStep = ( { label, detail, seconds } ) => log( { text: `STEP ${label}${seconds === undefined ? '' : ` ${seconds}s`} ${detail}` } )
    const result = await TrancoStore.update( { connection, stageCatalog: 'stage', entries, nowIso: () => new Date().toISOString(), onStep } )
    await connection.run( 'DETACH stage' )
    await connection.run( 'CHECKPOINT' )
    connection.closeSync()
    instance.closeSync()
    if( result.plan.gaps.length > 0 ) {
        log( { text: `WARNING months with missing days stay in ranks_recent until downloaded: ${JSON.stringify( result.plan.gaps )}` } )
    }
    log( { text: `READY ${Math.round( statSync( target ).size / 1e6 )} MB ${JSON.stringify( result.plan )}` } )
}


await main()
    .catch( ( error ) => {
        log( { text: `FAILED ${error.message}` } )
        process.exitCode = 1
    } )
