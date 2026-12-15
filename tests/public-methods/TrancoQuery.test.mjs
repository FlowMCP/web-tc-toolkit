import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { TrancoQuery } from '../../src/tranco/TrancoQuery.mjs'
import { createFakeConnection, dayRows } from '../helpers/fake-connection.mjs'


// Ten days in November 2026: the 5th has no list, the providers change on the 8th.
const DAYS = dayRows( { days: [ '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04' ], providers: 'alexa,umbrella' } )
    .concat( dayRows( { days: [ '2026-11-05' ], status: 'unavailable', providers: null } ) )
    .concat( dayRows( { days: [ '2026-11-06', '2026-11-07' ], providers: 'alexa,umbrella' } ) )
    .concat( dayRows( { days: [ '2026-11-08', '2026-11-09', '2026-11-10' ], providers: 'crux,radar' } ) )
const IDS = { 'example.de': 7, 'beispiel.de': 9, 'neu.de': 11 }
const RANKS = {
    7: [ [ '2026-11-01', 500 ], [ '2026-11-02', 450 ], [ '2026-11-04', 400 ], [ '2026-11-09', 300 ], [ '2026-11-10', 320 ] ],
    9: [ [ '2026-11-03', 9000 ], [ '2026-11-10', 9500 ] ],
    11: []
}
const queryConnection = ( { days = DAYS, extra = [] } = {} ) => {
    const rules = extra.concat( [
        [ /status, providers FROM days ORDER BY day/, days ],
        [ /FROM domains WHERE domain IN/, ( { sql } ) => Object.entries( IDS )
            .filter( ( [ domain ] ) => sql.includes( `'${domain}'` ) )
            .map( ( [ domain, id ] ) => ( { id: String( id ), domain } ) ) ],
        [ /WHERE domain_id = (\d+) AND day BETWEEN DATE '([\d-]+)' AND DATE '([\d-]+)'/, ( { sql } ) => {
            const [ , id, from, to ] = sql.match( /WHERE domain_id = (\d+) AND day BETWEEN DATE '([\d-]+)' AND DATE '([\d-]+)'/ )
            const rows = RANKS[ id ]
                .filter( ( [ day ] ) => day >= from && day <= to )
                .map( ( [ day, rank ] ) => ( { day, rank: String( rank ) } ) )

            return rows
        } ]
    ] )

    return createFakeConnection( { rules } )
}


describe( 'TrancoQuery.coverage', () => {
    it( 'names first and last day, missing days and provider periods', async () => {
        const coverage = await TrancoQuery.coverage( { connection: queryConnection() } )
        assert.equal( coverage.firstDay, '2026-11-01' )
        assert.equal( coverage.lastDay, '2026-11-10' )
        assert.equal( coverage.listedDays, 9 )
        assert.deepEqual( coverage.missingDays, [ '2026-11-05' ] )
        assert.deepEqual( coverage.providerPeriods, [
            { from: '2026-11-01', to: '2026-11-07', days: 6, providers: [ 'alexa', 'umbrella' ] },
            { from: '2026-11-08', to: '2026-11-10', days: 3, providers: [ 'crux', 'radar' ] }
        ] )
        assert.equal( coverage.listedList, undefined )
    } )

    it( 'refuses a missing connection', async () => {
        await assert.rejects( () => TrancoQuery.coverage( { connection: null } ), /TRANCO-QUERY-001/ )
    } )
} )


describe( 'TrancoQuery.history', () => {
    it( 'summarizes the range and builds a weekly series starting on Monday', async () => {
        const result = await TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: 'first', to: 'latest', interval: 'week' } )
        assert.equal( result.listed, true )
        assert.equal( result.daysInRange, 9 )
        assert.equal( result.daysListed, 5 )
        assert.deepEqual( result.latest, { day: '2026-11-10', rank: 320 } )
        assert.deepEqual( result.earliest, { day: '2026-11-01', rank: 500 } )
        assert.deepEqual( result.change, { places: 180, direction: 'up' } )
        assert.deepEqual( result.best, { day: '2026-11-09', rank: 300 } )
        assert.deepEqual( result.worst, { day: '2026-11-01', rank: 500 } )
        assert.deepEqual( result.series.map( ( point ) => point.period ), [ '2026-10-26', '2026-11-02', '2026-11-09' ] )
        assert.deepEqual( result.series[ 1 ], { period: '2026-11-02', rank: 400, day: '2026-11-04', best: 400, worst: 450, daysListed: 2 } )
        assert.equal( result.sources.length, 2 )
    } )

    it( 'gives day and month series', async () => {
        const daily = await TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: '2026-11-02', to: '2026-11-04', interval: 'day' } )
        assert.deepEqual( daily.series, [ { period: '2026-11-02', rank: 450 }, { period: '2026-11-04', rank: 400 } ] )
        assert.equal( daily.daysInRange, 3 )
        assert.equal( daily.sources.length, 1 )
        const monthly = await TrancoQuery.history( { connection: queryConnection(), domain: 'beispiel.de', from: 'first', to: 'latest', interval: 'month' } )
        assert.deepEqual( monthly.series, [ { period: '2026-11', rank: 9500, day: '2026-11-10', best: 9000, worst: 9500, daysListed: 2 } ] )
        assert.deepEqual( monthly.change, { places: -500, direction: 'down' } )
    } )

    it( 'tells an unknown domain from one without a rank in the range', async () => {
        const unknown = await TrancoQuery.history( { connection: queryConnection(), domain: 'fremd.de', from: 'first', to: 'latest', interval: 'month' } )
        assert.equal( unknown.listed, false )
        assert.equal( unknown.known, false )
        assert.deepEqual( unknown.series, [] )
        const quiet = await TrancoQuery.history( { connection: queryConnection(), domain: 'neu.de', from: 'first', to: 'latest', interval: 'month' } )
        assert.equal( quiet.known, true )
        assert.equal( quiet.listed, false )
        assert.equal( quiet.latest, null )
        const unchanged = await TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: '2026-11-10', to: '2026-11-10', interval: 'day' } )
        assert.deepEqual( unchanged.change, { places: 0, direction: 'unchanged' } )
    } )

    it( 'refuses too many points, a wrong range and wrong input', async () => {
        const many = dayRows( { days: Array.from( { length: 1200 }, ( _, index ) => new Date( Date.UTC( 2020, 0, 1 + index ) ).toISOString().slice( 0, 10 ) ) } )
        const longRanks = { 7: many.map( ( row, index ) => [ row.day, 100 + index ] ) }
        const connection = createFakeConnection( { rules: [
            [ /status, providers FROM days/, many ],
            [ /FROM domains WHERE domain IN/, [ { id: '7', domain: 'example.de' } ] ],
            [ /WHERE domain_id = 7/, longRanks[ 7 ].map( ( [ day, rank ] ) => ( { day, rank } ) ) ]
        ] } )
        await assert.rejects( () => TrancoQuery.history( { connection, domain: 'example.de', from: 'first', to: 'latest', interval: 'day' } ), /TRANCO-QUERY-008/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: '2026-11-09', to: '2026-11-02', interval: 'day' } ), /TRANCO-QUERY-010/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: 'first', to: '2026-11', interval: 'day' } ), /TRANCO-QUERY-012: to must be YYYY-MM-DD or latest/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: 'start', to: 'latest', interval: 'day' } ), /TRANCO-QUERY-012: from must be YYYY-MM-DD or first/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection(), domain: 'Example.DE', from: 'first', to: 'latest', interval: 'day' } ), /TRANCO-QUERY-002/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection(), domain: 'example.de', from: 'first', to: 'latest', interval: 'year' } ), /TRANCO-QUERY-004/ )
        await assert.rejects( () => TrancoQuery.history( { connection: queryConnection( { days: [] } ), domain: 'example.de', from: 'first', to: 'latest', interval: 'day' } ), /TRANCO-QUERY-007/ )
    } )
} )


describe( 'TrancoQuery.compare', () => {
    it( 'puts the most popular first and unlisted domains last', async () => {
        const result = await TrancoQuery.compare( { connection: queryConnection(), domains: [ 'neu.de', 'beispiel.de', 'example.de' ], from: 'first', to: 'latest', interval: 'month' } )
        assert.deepEqual( result.domains.map( ( item ) => `${item.place}:${item.domain}` ), [ '1:example.de', '2:beispiel.de', '3:neu.de' ] )
        assert.equal( result.count, 3 )
        assert.equal( result.listedCount, 2 )
        assert.equal( result.sources.length, 2 )
    } )

    it( 'needs 2..10 valid domains', async () => {
        await assert.rejects( () => TrancoQuery.compare( { connection: queryConnection(), domains: [ 'example.de' ], from: 'first', to: 'latest', interval: 'month' } ), /TRANCO-QUERY-003/ )
        await assert.rejects( () => TrancoQuery.compare( { connection: queryConnection(), domains: [ 'example.de', 'no domain' ], from: 'first', to: 'latest', interval: 'month' } ), /TRANCO-QUERY-002: domains\[1\]/ )
        await assert.rejects( () => TrancoQuery.compare( { connection: queryConnection(), domains: [ 'example.de', 'beispiel.de' ], from: 'first', to: 'latest', interval: 'hour' } ), /TRANCO-QUERY-004/ )
    } )
} )


describe( 'TrancoQuery.snapshot', () => {
    const snapshotRows = [ [ /AND domain_id IN \(/, [
        { domain_id: '7', day: '2026-11-04', rank: '400' }, { domain_id: '7', day: '2026-11-10', rank: '320' },
        { domain_id: '9', day: '2026-11-10', rank: '9500' }
    ] ] ]

    it( 'ranks many domains on a day against a compare day', async () => {
        const result = await TrancoQuery.snapshot( { connection: queryConnection( { extra: snapshotRows } ), domains: [ 'beispiel.de', 'fremd.de', 'example.de' ], day: 'latest', compareDay: '2026-11-05' } )
        assert.equal( result.day, '2026-11-10' )
        assert.equal( result.compareDay, '2026-11-04' )
        assert.equal( result.requestedCompareDay, '2026-11-05' )
        assert.deepEqual( result.results, [
            { domain: 'example.de', rank: 320, compareRank: 400, placesChange: 80 },
            { domain: 'beispiel.de', rank: 9500, compareRank: null, placesChange: null },
            { domain: 'fremd.de', rank: null, compareRank: null, placesChange: null }
        ] )
        assert.equal( result.listedCount, 2 )
    } )

    it( 'works without a compare day and without any known domain', async () => {
        const connection = queryConnection( { extra: snapshotRows } )
        const single = await TrancoQuery.snapshot( { connection, domains: [ 'example.de' ], day: '2026-11-10' } )
        assert.deepEqual( single.results, [ { domain: 'example.de', rank: 320 } ] )
        assert.equal( single.compareDay, null )
        const none = await TrancoQuery.snapshot( { connection, domains: [ 'fremd.de' ], day: 'latest', compareDay: null } )
        assert.deepEqual( none.results, [ { domain: 'fremd.de', rank: null } ] )
    } )

    it( 'refuses days outside the stored lists', async () => {
        await assert.rejects( () => TrancoQuery.snapshot( { connection: queryConnection(), domains: [ 'example.de' ], day: '2026-12-01' } ), /TRANCO-QUERY-011/ )
        await assert.rejects( () => TrancoQuery.snapshot( { connection: queryConnection(), domains: [], day: 'latest' } ), /TRANCO-QUERY-003/ )
        const gap = dayRows( { days: [ '2026-01-01' ] } ).concat( dayRows( { days: Array.from( { length: 40 }, ( _, index ) => new Date( Date.UTC( 2026, 0, 2 + index ) ).toISOString().slice( 0, 10 ) ), status: 'unavailable' } ) ).concat( dayRows( { days: [ '2026-02-11' ] } ) )
        await assert.rejects( () => TrancoQuery.snapshot( { connection: queryConnection( { days: gap } ), domains: [ 'example.de' ], day: '2026-02-08' } ), /no list within 31 days/ )
    } )
} )


describe( 'TrancoQuery.top', () => {
    it( 'reads the top of a day with and without an ending', async () => {
        const connection = queryConnection( { extra: [
            [ /^WITH t AS/, [ { rank: '1', domain: 'google.com', total: null }, { rank: '2', domain: 'example.de', total: null } ] ],
            [ /count\( \* \) OVER \(\) AS total FROM daily_ranks/, [ { rank: '17', domain: 'example.de', total: '3000' } ] ]
        ] } )
        const all = await TrancoQuery.top( { connection, day: 'latest', limit: 2, offset: 0 } )
        assert.equal( all.total, 1000000 )
        assert.equal( all.suffix, null )
        assert.deepEqual( all.results, [ { rank: 1, domain: 'google.com' }, { rank: 2, domain: 'example.de' } ] )
        const german = await TrancoQuery.top( { connection, day: '2026-11-05', suffix: 'de', limit: 10, offset: 0 } )
        assert.equal( german.day, '2026-11-04' )
        assert.equal( german.total, 3000 )
        assert.match( connection.statements.at( -1 ).sql, /LIKE '%\.de'/ )
    } )

    it( 'answers an ending without matches with total 0 and refuses bad input', async () => {
        const empty = await TrancoQuery.top( { connection: queryConnection(), day: 'latest', suffix: 'co.uk', limit: 5, offset: 0 } )
        assert.equal( empty.total, 0 )
        await assert.rejects( () => TrancoQuery.top( { connection: queryConnection(), day: 'latest', suffix: '.de', limit: 5, offset: 0 } ), /TRANCO-QUERY-005/ )
        await assert.rejects( () => TrancoQuery.top( { connection: queryConnection(), day: 'latest', limit: 0, offset: 0 } ), /TRANCO-QUERY-006: limit/ )
        await assert.rejects( () => TrancoQuery.top( { connection: queryConnection(), day: 'latest', limit: 5, offset: -1 } ), /TRANCO-QUERY-006: offset/ )
    } )
} )


describe( 'TrancoQuery.search', () => {
    const PUNYCODE = /^SELECT id, domain FROM domains WHERE contains\( domain, 'xn--' \)/
    const encodedNames = [
        { id: '50', domain: 'xn--getrnke-shop-jcb.de' },
        { id: '51', domain: 'xn--allestrungen-9ib.de' },
        { id: '52', domain: 'xn--a.de' }
    ]
    const searchConnection = ( { hits, names, total } ) => queryConnection( { extra: [
        [ PUNYCODE, encodedNames ],
        [ /^WITH c AS MATERIALIZED/, [ { kind: 'summary', domain: null, rank: null, names: String( names ), total: String( total ) } ].concat( hits ) ]
    ] } )

    it( 'searches the word, its umlaut form and decoded punycode names, best rank first', async () => {
        const hits = [
            { kind: 'hit', domain: 'getraenke-news.de', rank: 9000, names: null, total: null },
            { kind: 'hit', domain: 'xn--getrnke-shop-jcb.de', rank: 300, names: null, total: null }
        ]
        const connection = searchConnection( { hits, names: 40, total: 6 } )
        const result = await TrancoQuery.search( { connection, word: 'getraenke', day: 'latest', limit: 2 } )
        assert.equal( result.word, 'getraenke' )
        assert.equal( result.day, '2026-11-10' )
        assert.equal( result.suffix, null )
        assert.deepEqual( result.searchedForms, [ { form: 'getraenke', kind: 'typed' }, { form: 'getränke', kind: 'umlauts' } ] )
        assert.equal( result.punycodeNames, 3 )
        assert.equal( result.namesInHistory, 40 )
        assert.equal( result.total, 6 )
        assert.equal( result.truncated, true )
        assert.deepEqual( result.results, [
            { rank: 300, domain: 'xn--getrnke-shop-jcb.de', unicode: 'getränke-shop.de', matchedForm: 'getränke' },
            { rank: 9000, domain: 'getraenke-news.de', unicode: 'getraenke-news.de', matchedForm: 'getraenke' }
        ] )
        const sql = connection.statements.at( -1 ).sql
        assert.match( sql, /NOT contains\( domain, 'xn--' \) AND \( contains\( domain, 'getraenke' \) \)/ )
        assert.match( sql, /UNION ALL SELECT id, domain FROM domains WHERE id IN \( 50 \)/ )
        assert.match( sql, /r\.day = DATE '2026-11-10'/ )
        assert.match( sql, /ORDER BY rank LIMIT 2/ )
    } )

    it( 'folds case, searches the transliteration in plain names and keeps one ending', async () => {
        const hits = [ { kind: 'hit', domain: 'xn--allestrungen-9ib.de', rank: 128276, names: null, total: null } ]
        const connection = searchConnection( { hits, names: 6, total: 1 } )
        const result = await TrancoQuery.search( { connection, word: '  Störungen ', day: '2026-11-05', suffix: 'de', limit: 10 } )
        assert.equal( result.word, 'störungen' )
        assert.equal( result.day, '2026-11-04' )
        assert.equal( result.requestedDay, '2026-11-05' )
        assert.equal( result.suffix, 'de' )
        assert.deepEqual( result.searchedForms.map( ( item ) => item.kind ), [ 'typed', 'transliteration' ] )
        assert.equal( result.truncated, false )
        assert.deepEqual( result.results, [ { rank: 128276, domain: 'xn--allestrungen-9ib.de', unicode: 'allestörungen.de', matchedForm: 'störungen' } ] )
        const [ encodedSql, mainSql ] = connection.statements.slice( -2 ).map( ( statement ) => statement.sql )
        assert.match( encodedSql, /LIKE '%\.de'/ )
        assert.match( mainSql, /AND \( contains\( domain, 'stoerungen' \) \) AND domain LIKE '%\.de'/ )
        assert.doesNotMatch( mainSql, /contains\( domain, 'störungen' \)/ )
        assert.match( mainSql, /id IN \( 51 \)/ )
    } )

    it( 'answers no hit with total 0 and searches no plain names for a word without a latin form', async () => {
        const plain = await TrancoQuery.search( { connection: searchConnection( { hits: [], names: 0, total: 0 } ), word: 'nirgends', day: 'latest', limit: 50 } )
        assert.equal( plain.total, 0 )
        assert.equal( plain.namesInHistory, 0 )
        assert.equal( plain.truncated, false )
        assert.deepEqual( plain.results, [] )
        const connection = searchConnection( { hits: [], names: 0, total: 0 } )
        const cyrillic = await TrancoQuery.search( { connection, word: 'москва', day: 'latest', suffix: null, limit: 50 } )
        assert.deepEqual( cyrillic.searchedForms, [ { form: 'москва', kind: 'typed' } ] )
        assert.equal( cyrillic.suffix, null )
        const sql = connection.statements.at( -1 ).sql
        assert.match( sql, /AND \( FALSE \)/ )
        assert.doesNotMatch( sql, /UNION ALL SELECT id, domain FROM domains WHERE id IN/ )
    } )

    it( 'refuses a word that is no part of a name and wrong settings', async () => {
        const connection = queryConnection()
        await assert.rejects( () => TrancoQuery.search( { connection, word: 'a', day: 'latest', limit: 5 } ), /TRANCO-QUERY-013/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: 'getraenke.de', day: 'latest', limit: 5 } ), /TRANCO-QUERY-013/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: '--', day: 'latest', limit: 5 } ), /TRANCO-QUERY-013/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: 42, day: 'latest', limit: 5 } ), /TRANCO-QUERY-013: .*got "42"/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: 'shop', day: 'latest', suffix: '.de', limit: 5 } ), /TRANCO-QUERY-005/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: 'shop', day: 'latest', limit: 1001 } ), /TRANCO-QUERY-006/ )
        await assert.rejects( () => TrancoQuery.search( { connection, word: 'shop', day: '2027-01-01', limit: 5 } ), /TRANCO-QUERY-011/ )
        await assert.rejects( () => TrancoQuery.search( { connection: queryConnection( { days: [] } ), word: 'shop', day: 'latest', limit: 5 } ), /TRANCO-QUERY-007/ )
        await assert.rejects( () => TrancoQuery.search( { connection: {}, word: 'shop', day: 'latest', limit: 5 } ), /TRANCO-QUERY-001/ )
    } )
} )


describe( 'TrancoQuery.movers', () => {
    const moverRows = [ [ /FULL OUTER JOIN/, [
        { domain: 'aufsteiger.de', rank_from: '20000', rank_to: '10000', total: '2' },
        { domain: 'neu.de', rank_from: null, rank_to: '900', total: '2' }
    ] ] ]
    const base = { from: '2026-11-01', to: 'latest', band: 100000, limit: 10 }

    it( 'builds the filter of each direction and maps the rows', async () => {
        const connection = queryConnection( { extra: moverRows } )
        const climbers = await TrancoQuery.movers( Object.assign( { connection, direction: 'climbers', measure: 'ratio' }, base ) )
        assert.equal( climbers.total, 2 )
        assert.deepEqual( climbers.results[ 0 ], { domain: 'aufsteiger.de', rankFrom: 20000, rankTo: 10000, placesChange: 10000, factor: 2 } )
        assert.deepEqual( climbers.results[ 1 ], { domain: 'neu.de', rankFrom: null, rankTo: 900, placesChange: null, factor: null } )
        assert.equal( climbers.sources.length, 2 )
        assert.match( connection.statements.at( -1 ).sql, /ORDER BY ln\( j\.rank_from::DOUBLE \/ j\.rank_to \) DESC/ )
        await TrancoQuery.movers( Object.assign( { connection, direction: 'fallers', measure: 'places', suffix: 'de' }, base ) )
        assert.match( connection.statements.at( -1 ).sql, /j\.rank_from <= 100000 AND j\.rank_to > j\.rank_from.*LIKE '%\.de'.*ORDER BY j\.rank_to - j\.rank_from DESC/s )
        await TrancoQuery.movers( Object.assign( { connection, direction: 'entered', measure: 'places' }, base ) )
        assert.match( connection.statements.at( -1 ).sql, /j\.rank_from IS NULL OR j\.rank_from > 100000/ )
        await TrancoQuery.movers( Object.assign( { connection, direction: 'left', measure: 'ratio' }, base ) )
        assert.match( connection.statements.at( -1 ).sql, /j\.rank_to IS NULL OR j\.rank_to > 100000/ )
    } )

    it( 'answers no moves with total 0 and refuses wrong settings', async () => {
        const none = await TrancoQuery.movers( Object.assign( { connection: queryConnection(), direction: 'climbers', measure: 'places' }, base ) )
        assert.equal( none.total, 0 )
        await assert.rejects( () => TrancoQuery.movers( Object.assign( { connection: queryConnection(), direction: 'up', measure: 'places' }, base ) ), /TRANCO-QUERY-004/ )
        await assert.rejects( () => TrancoQuery.movers( Object.assign( { connection: queryConnection(), direction: 'climbers', measure: 'places' }, base, { band: 0 } ) ), /TRANCO-QUERY-009/ )
        await assert.rejects( () => TrancoQuery.movers( Object.assign( { connection: queryConnection(), direction: 'climbers', measure: 'places' }, base, { from: '2026-11-10' } ) ), /TRANCO-QUERY-010/ )
    } )
} )
