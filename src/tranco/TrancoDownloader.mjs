import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { TrancoCalendar } from './TrancoCalendar.mjs'


//
// TrancoDownloader
// ----------------
// Fetches the daily standard Tranco lists (top one million registrable
// domains) and keeps them as raw files:
//
//   <rawDir>/<YYYY>/<YYYY-MM-DD>.csv.gz   the list, "rank,domain" per line
//   <rawDir>/<YYYY>/<YYYY-MM-DD>.json     what Tranco said about the day
//
// The .json file is written last and marks a finished day, so a stopped run
// resumes where it stopped. A day without a list gets a .json with status
// "unavailable" (or "failed" when Tranco reports a failed list), so it is not
// asked again. fetch is injected; the Tranco API allows one request per
// second, the caller sets the pause between days.
//

const API_ROOT = 'https://tranco-list.eu/api/lists/date'
const LIST_SIZE = 1000000
const RETRY_STATUSES = [ 429, 500, 502, 503, 504 ]


export class TrancoDownloader {
    static paths( { rawDir, day } ) {
        TrancoDownloader.#assertText( { value: rawDir, name: 'rawDir' } )
        if( !TrancoCalendar.isDay( { value: day } ).valid ) {
            throw new Error( `TRANCO-DOWNLOAD-002: day must be YYYY-MM-DD, got "${day}"` )
        }
        const folder = join( rawDir, day.slice( 0, 4 ) )
        const paths = {
            folder,
            list: join( folder, `${day}.csv.gz` ),
            info: join( folder, `${day}.json` )
        }

        return paths
    }


    static readInfo( { rawDir, day } ) {
        const { info } = TrancoDownloader.paths( { rawDir, day } )
        if( !existsSync( info ) ) { return { found: false, record: null } }
        const record = JSON.parse( readFileSync( info, 'utf8' ) )

        return { found: true, record }
    }


    // Every finished day of the raw folder as an entry for TrancoStore, oldest first.
    static entries( { rawDir } ) {
        TrancoDownloader.#assertText( { value: rawDir, name: 'rawDir' } )
        if( !existsSync( rawDir ) ) {
            throw new Error( 'TRANCO-DOWNLOAD-008: raw folder does not exist' )
        }
        const entries = readdirSync( rawDir )
            .filter( ( name ) => /^\d{4}$/.test( name ) )
            .sort()
            .flatMap( ( year ) => readdirSync( join( rawDir, year ) )
                .filter( ( name ) => /^\d{4}-\d{2}-\d{2}\.json$/.test( name ) )
                .sort()
                .map( ( name ) => {
                    const day = name.slice( 0, 10 )
                    const { record } = TrancoDownloader.readInfo( { rawDir, day } )
                    const { list } = TrancoDownloader.paths( { rawDir, day } )
                    if( record.status === 'listed' && !existsSync( list ) ) {
                        throw new Error( `TRANCO-DOWNLOAD-009: ${day} is listed but its .csv.gz is missing` )
                    }
                    const entry = record.status === 'listed' ? Object.assign( {}, record, { file: list } ) : record

                    return entry
                } ) )

        return { entries }
    }


    // Asks Tranco for the standard list of a day ('latest' or YYYY-MM-DD).
    static async fetchInfo( { fetchImpl, day, userAgent, timeoutMs } ) {
        TrancoDownloader.#assertFetch( { fetchImpl } )
        const query = day === 'latest' ? 'latest' : TrancoCalendar.compact( { day } ).text
        const url = `${API_ROOT}/${query}?subdomains=false`
        const response = await fetchImpl( url, { headers: { 'User-Agent': userAgent, 'Accept': 'application/json' }, signal: AbortSignal.timeout( timeoutMs ) } )
        if( response.status === 404 ) {
            return { status: 'unavailable', info: null }
        }
        if( response.status !== 200 ) {
            const error = new Error( `TRANCO-DOWNLOAD-003: list info for ${day} answered HTTP ${response.status}` )
            error.httpStatus = response.status
            throw error
        }
        const body = await response.json()
        if( body.available === false ) {
            return { status: 'unavailable', info: null }
        }
        const configuration = body.configuration === undefined || body.configuration === null ? {} : body.configuration
        const createdOn = typeof body.created_on === 'string' ? body.created_on : null
        // The list of day D ends its window on D; it is usually created at 22:00 UTC
        // on D, but some lists were created the next morning, so endDate names the day.
        const listDay = typeof configuration.endDate === 'string'
            ? configuration.endDate
            : ( createdOn === null ? null : createdOn.slice( 0, 10 ) )
        const info = {
            listId: body.list_id,
            createdOn,
            listDay,
            startDate: configuration.startDate === undefined ? null : configuration.startDate,
            endDate: configuration.endDate === undefined ? null : configuration.endDate,
            providers: Array.isArray( configuration.providers ) ? configuration.providers : [],
            combinationMethod: configuration.combinationMethod === undefined ? null : configuration.combinationMethod,
            listPrefix: configuration.listPrefix === undefined ? null : configuration.listPrefix,
            download: `https://tranco-list.eu/download/${body.list_id}/${LIST_SIZE}`
        }
        const status = body.failed === true ? 'failed' : 'listed'

        return { status, info }
    }


    // Streams one list into <day>.csv.gz (via a .part file) and counts the lines.
    static async fetchList( { fetchImpl, url, target, userAgent, timeoutMs } ) {
        TrancoDownloader.#assertFetch( { fetchImpl } )
        const response = await fetchImpl( url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout( timeoutMs ) } )
        if( response.status !== 200 || response.body === null ) {
            const error = new Error( `TRANCO-DOWNLOAD-004: list download answered HTTP ${response.status}` )
            error.httpStatus = response.status
            throw error
        }
        const counter = { lines: 0, bytes: 0, head: '' }
        const counting = new Transform( {
            transform( chunk, encoding, done ) {
                counter.bytes += chunk.length
                if( counter.head.length < 200 ) { counter.head += chunk.subarray( 0, 200 ).toString( 'utf8' ) }
                counter.lines += chunk.reduce( ( sum, byte ) => byte === 10 ? sum + 1 : sum, 0 )
                done( null, chunk )
            }
        } )
        const part = `${target}.part`
        await pipeline( Readable.fromWeb( response.body ), counting, createGzip( { level: 6 } ), createWriteStream( part ) )
        if( !/^1,[^\s,]+\r?\n/.test( counter.head ) ) {
            throw new Error( `TRANCO-DOWNLOAD-005: list does not start with "1,<domain>": ${JSON.stringify( counter.head.slice( 0, 60 ) )}` )
        }
        renameSync( part, target )

        return { rows: counter.lines, bytes: counter.bytes, gzBytes: statSync( target ).size }
    }


    // Fetches every day from `from` to `to` that has no .json yet.
    static async run( { fetchImpl, rawDir, from, to, gapMs, retries, retryDelayMs, userAgent, timeoutMs, sleep, onDay, nowIso } ) {
        TrancoDownloader.#assertFetch( { fetchImpl } )
        TrancoDownloader.#assertText( { value: rawDir, name: 'rawDir' } )
        TrancoDownloader.#assertText( { value: userAgent, name: 'userAgent' } )
        const numbers = { gapMs, retries, retryDelayMs, timeoutMs }
        Object.entries( numbers )
            .forEach( ( [ name, value ] ) => {
                if( !Number.isInteger( value ) || value < 0 ) {
                    throw new Error( `TRANCO-DOWNLOAD-001: ${name} must be an integer >= 0` )
                }
            } )
        if( typeof sleep !== 'function' || typeof onDay !== 'function' || typeof nowIso !== 'function' ) {
            throw new Error( 'TRANCO-DOWNLOAD-001: sleep, onDay and nowIso must be functions' )
        }
        const { days } = TrancoCalendar.range( { from, to } )
        const open = days
            .filter( ( day ) => !TrancoDownloader.readInfo( { rawDir, day } ).found )
        const context = { fetchImpl, rawDir, gapMs, retries, retryDelayMs, userAgent, timeoutMs, sleep, onDay, nowIso }
        const totals = await open
            .reduce( ( promise, day ) => promise.then( async ( sum ) => {
                const { status } = await TrancoDownloader.#fetchDay( { context, day } )
                sum[ status ] = sum[ status ] + 1
                await sleep( { ms: gapMs } )

                return sum
            } ), Promise.resolve( { listed: 0, unavailable: 0, failed: 0 } ) )

        return { requested: days.length, skipped: days.length - open.length, fetched: totals }
    }


    static async #fetchDay( { context, day } ) {
        const { fetchImpl, rawDir, userAgent, timeoutMs, onDay, nowIso, sleep, gapMs } = context
        const paths = TrancoDownloader.paths( { rawDir, day } )
        if( !existsSync( paths.folder ) ) { mkdirSync( paths.folder, { recursive: true } ) }

        const { status, info } = await TrancoDownloader.#withRetry( {
            context, label: `info ${day}`,
            call: () => TrancoDownloader.fetchInfo( { fetchImpl, day, userAgent, timeoutMs } )
        } )
        if( status !== 'listed' ) {
            const record = { day, status, checkedAt: nowIso(), listId: info === null ? null : info.listId }
            TrancoDownloader.#writeJson( { path: paths.info, record } )
            onDay( { day, status, record } )

            return { status }
        }
        if( info.listDay !== null && info.listDay !== day ) {
            throw new Error( `TRANCO-DOWNLOAD-006: Tranco answered the list of ${info.listDay} for ${day}` )
        }
        await sleep( { ms: gapMs } )
        const counts = await TrancoDownloader.#withRetry( {
            context, label: `list ${day}`,
            call: () => TrancoDownloader.fetchList( { fetchImpl, url: info.download, target: paths.list, userAgent, timeoutMs } )
        } )
        const record = Object.assign( { day, status }, info, counts, { downloadedAt: nowIso() } )
        TrancoDownloader.#writeJson( { path: paths.info, record } )
        onDay( { day, status, record } )

        return { status }
    }


    static async #withRetry( { context, label, call } ) {
        const { retries, retryDelayMs, sleep } = context
        const attempt = async ( { number } ) => {
            const outcome = await call()
                .then( ( value ) => ( { value } ) )
                .catch( ( error ) => ( { error } ) )
            if( outcome.error === undefined ) { return outcome.value }
            const retryable = outcome.error.httpStatus === undefined || RETRY_STATUSES.includes( outcome.error.httpStatus )
            if( !retryable || number >= retries ) {
                throw new Error( `TRANCO-DOWNLOAD-007: ${label} failed after ${number + 1} attempt(s): ${outcome.error.message}` )
            }
            await sleep( { ms: retryDelayMs * ( number + 1 ) } )
            const next = await attempt( { number: number + 1 } )

            return next
        }
        const value = await attempt( { number: 0 } )

        return value
    }


    static #writeJson( { path, record } ) {
        const part = `${path}.part`
        writeFileSync( part, `${JSON.stringify( record, null, 4 )}\n` )
        renameSync( part, path )
    }


    static #assertFetch( { fetchImpl } ) {
        if( typeof fetchImpl !== 'function' ) {
            throw new Error( 'TRANCO-DOWNLOAD-001: fetchImpl must be a fetch function' )
        }
    }


    static #assertText( { value, name } ) {
        if( typeof value !== 'string' || value.length === 0 ) {
            throw new Error( `TRANCO-DOWNLOAD-001: ${name} must be a non-empty text` )
        }
    }
}
