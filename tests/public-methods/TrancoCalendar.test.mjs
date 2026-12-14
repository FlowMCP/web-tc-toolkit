import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { TrancoCalendar } from '../../src/tranco/TrancoCalendar.mjs'


describe( 'TrancoCalendar', () => {
    it( 'names the first Tranco list day', () => {
        assert.equal( TrancoCalendar.firstListDay().day, '2019-02-18' )
    } )

    it( 'accepts real calendar days only', () => {
        assert.equal( TrancoCalendar.isDay( { value: '2024-02-29' } ).valid, true )
        assert.equal( TrancoCalendar.isDay( { value: '2023-02-29' } ).valid, false )
        assert.equal( TrancoCalendar.isDay( { value: '2024-2-1' } ).valid, false )
        assert.equal( TrancoCalendar.isDay( { value: 20240201 } ).valid, false )
    } )

    it( 'accepts months 01..12', () => {
        assert.equal( TrancoCalendar.isMonth( { value: '2026-12' } ).valid, true )
        assert.equal( TrancoCalendar.isMonth( { value: '2026-13' } ).valid, false )
        assert.equal( TrancoCalendar.isMonth( { value: null } ).valid, false )
    } )

    it( 'adds days across month and year ends', () => {
        assert.equal( TrancoCalendar.addDays( { day: '2026-12-31', count: 1 } ).day, '2027-01-01' )
        assert.equal( TrancoCalendar.addDays( { day: '2024-03-01', count: -1 } ).day, '2024-02-29' )
        assert.throws( () => TrancoCalendar.addDays( { day: '2024-03-01', count: 1.5 } ), /TRANCO-CAL-002/ )
        assert.throws( () => TrancoCalendar.addDays( { day: 'x', count: 1 } ), /TRANCO-CAL-001/ )
    } )

    it( 'counts days and lists a range', () => {
        assert.equal( TrancoCalendar.daysBetween( { from: '2026-11-01', to: '2026-12-01' } ).days, 30 )
        assert.deepEqual( TrancoCalendar.range( { from: '2026-12-30', to: '2027-01-02' } ).days, [ '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02' ] )
        assert.throws( () => TrancoCalendar.range( { from: '2026-12-02', to: '2026-12-01' } ), /TRANCO-CAL-003/ )
        assert.throws( () => TrancoCalendar.range( { from: '1900-01-01', to: '2026-12-01' } ), /TRANCO-CAL-004/ )
    } )

    it( 'returns the month of a day and all days of a month', () => {
        assert.equal( TrancoCalendar.monthOf( { day: '2026-11-30' } ).month, '2026-11' )
        const february = TrancoCalendar.daysOfMonth( { month: '2024-02' } )
        assert.equal( february.days.length, 29 )
        assert.equal( february.last, '2024-02-29' )
        assert.throws( () => TrancoCalendar.daysOfMonth( { month: '2024-2' } ), /TRANCO-CAL-005/ )
    } )

    it( 'starts the first month at the first list day', () => {
        const first = TrancoCalendar.daysOfMonth( { month: '2019-02' } )
        assert.equal( first.first, '2019-02-18' )
        assert.equal( first.days.length, 11 )
    } )

    it( 'writes a day without dashes for the API', () => {
        assert.equal( TrancoCalendar.compact( { day: '2019-02-18' } ).text, '20190218' )
    } )
} )
