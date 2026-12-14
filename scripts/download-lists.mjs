// Download the daily Tranco standard lists into a raw folder (see src/tranco/TrancoDownloader.mjs).
//
// Usage (every value comes from the environment and is required):
//   TRANCO_RAW_DIR         raw folder (external drive), e.g. <drive>/data/tc/raw
//   TRANCO_FROM            first day YYYY-MM-DD (Tranco lists exist since 2019-02-18)
//   TRANCO_TO              last day YYYY-MM-DD or "latest" (the newest published list)
//   TRANCO_GAP_MS          pause between requests in ms, at least 1000 (the API allows one request per second)
//   TRANCO_RETRIES         retries per request after HTTP 429/5xx or a network error, e.g. 4
//   TRANCO_RETRY_DELAY_MS  first retry pause in ms, grows with every retry, e.g. 10000
//   TRANCO_TIMEOUT_MS      timeout per request in ms, e.g. 180000
//
//   taskpolicy -c background nice -n 19 node scripts/download-lists.mjs
//
// Days that already have a .json file are skipped, so a stopped run resumes.
// Exit codes: 0 done, 1 error (the message starts with a TRANCO- code).

import { TrancoCalendar } from '../src/tranco/TrancoCalendar.mjs'
import { TrancoDownloader } from '../src/tranco/TrancoDownloader.mjs'


const USER_AGENT = 'FlowMCP-web-tc-toolkit/0.1 (+https://github.com/FlowMCP/web-tc-toolkit)'
const MIN_GAP_MS = 1000


const log = ( { text } ) => {
    console.log( `${new Date().toISOString()} ${text}` )
}


const readSettings = () => {
    const names = [ 'TRANCO_RAW_DIR', 'TRANCO_FROM', 'TRANCO_TO', 'TRANCO_GAP_MS', 'TRANCO_RETRIES', 'TRANCO_RETRY_DELAY_MS', 'TRANCO_TIMEOUT_MS' ]
    const settings = names
        .reduce( ( map, name ) => {
            const value = process.env[ name ]
            if( value === undefined || value.length === 0 ) {
                throw new Error( `TRANCO-SCRIPT-001: environment variable ${name} is required` )
            }
            map[ name ] = value

            return map
        }, {} )
    const numbers = [ 'TRANCO_GAP_MS', 'TRANCO_RETRIES', 'TRANCO_RETRY_DELAY_MS', 'TRANCO_TIMEOUT_MS' ]
    numbers
        .forEach( ( name ) => {
            if( !/^\d+$/.test( settings[ name ] ) ) {
                throw new Error( `TRANCO-SCRIPT-002: ${name} must be a whole number, got "${settings[ name ]}"` )
            }
        } )
    if( Number( settings[ 'TRANCO_GAP_MS' ] ) < MIN_GAP_MS ) {
        throw new Error( `TRANCO-SCRIPT-003: TRANCO_GAP_MS must be at least ${MIN_GAP_MS} (one request per second)` )
    }

    return { settings }
}


const main = async () => {
    const { settings } = readSettings()
    const sleep = ( { ms } ) => new Promise( ( resolve ) => setTimeout( resolve, ms ) )
    const common = {
        fetchImpl: fetch,
        userAgent: USER_AGENT,
        timeoutMs: Number( settings[ 'TRANCO_TIMEOUT_MS' ] )
    }
    const to = settings[ 'TRANCO_TO' ] === 'latest'
        ? await ( async () => {
            const { status, info } = await TrancoDownloader.fetchInfo( Object.assign( { day: 'latest' }, common ) )
            if( status !== 'listed' || info.listDay === null ) {
                throw new Error( 'TRANCO-SCRIPT-004: Tranco did not name a latest list' )
            }
            await sleep( { ms: Number( settings[ 'TRANCO_GAP_MS' ] ) } )

            return info.listDay
        } )()
        : settings[ 'TRANCO_TO' ]
    const from = settings[ 'TRANCO_FROM' ]
    const first = TrancoCalendar.firstListDay().day
    if( from < first ) {
        throw new Error( `TRANCO-SCRIPT-005: TRANCO_FROM ${from} is before the first Tranco list (${first})` )
    }
    log( { text: `START ${from} .. ${to} into ${settings[ 'TRANCO_RAW_DIR' ]}` } )

    const onDay = ( { day, status, record } ) => {
        const detail = status === 'listed'
            ? `${record.listId} ${record.rows} rows ${Math.round( record.gzBytes / 1e5 ) / 10} MB gz [${record.providers.join( ',' )}]`
            : ''
        log( { text: `DAY ${day} ${status} ${detail}` } )
    }
    const result = await TrancoDownloader.run( Object.assign( {}, common, {
        rawDir: settings[ 'TRANCO_RAW_DIR' ],
        from,
        to,
        gapMs: Number( settings[ 'TRANCO_GAP_MS' ] ),
        retries: Number( settings[ 'TRANCO_RETRIES' ] ),
        retryDelayMs: Number( settings[ 'TRANCO_RETRY_DELAY_MS' ] ),
        sleep,
        onDay,
        nowIso: () => new Date().toISOString()
    } ) )
    log( { text: `DONE ${JSON.stringify( result )}` } )
}


await main()
    .catch( ( error ) => {
        log( { text: `FAILED ${error.message}` } )
        process.exitCode = 1
    } )
