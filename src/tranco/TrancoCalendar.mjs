//
// TrancoCalendar
// --------------
// Day arithmetic for the daily Tranco lists. A day is always the text
// YYYY-MM-DD of a real calendar day (UTC); a month is YYYY-MM. Tranco publishes
// one standard list per day since 2019-02-18 (the list of day D is created at
// 22:00 UTC on D).
//

const DAY_MS = 86400000
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/
const FIRST_LIST_DAY = '2019-02-18'
const MAX_RANGE_DAYS = 20000


export class TrancoCalendar {
    static firstListDay() {
        return { day: FIRST_LIST_DAY }
    }


    static isDay( { value } ) {
        if( typeof value !== 'string' ) { return { valid: false } }
        const match = value.match( DAY_PATTERN )
        if( match === null ) { return { valid: false } }
        const ms = Date.parse( `${value}T00:00:00Z` )
        const valid = !Number.isNaN( ms ) && new Date( ms ).toISOString().slice( 0, 10 ) === value

        return { valid }
    }


    static isMonth( { value } ) {
        if( typeof value !== 'string' ) { return { valid: false } }
        const match = value.match( MONTH_PATTERN )
        const valid = match !== null && Number( match[ 2 ] ) >= 1 && Number( match[ 2 ] ) <= 12

        return { valid }
    }


    static addDays( { day, count } ) {
        TrancoCalendar.#assertDay( { day, name: 'day' } )
        if( !Number.isInteger( count ) ) {
            throw new Error( 'TRANCO-CAL-002: count must be an integer' )
        }
        const ms = Date.parse( `${day}T00:00:00Z` ) + count * DAY_MS
        const result = new Date( ms ).toISOString().slice( 0, 10 )

        return { day: result }
    }


    static daysBetween( { from, to } ) {
        TrancoCalendar.#assertDay( { day: from, name: 'from' } )
        TrancoCalendar.#assertDay( { day: to, name: 'to' } )
        const days = Math.round( ( Date.parse( `${to}T00:00:00Z` ) - Date.parse( `${from}T00:00:00Z` ) ) / DAY_MS )

        return { days }
    }


    static range( { from, to } ) {
        const { days } = TrancoCalendar.daysBetween( { from, to } )
        if( days < 0 ) {
            throw new Error( `TRANCO-CAL-003: from (${from}) is after to (${to})` )
        }
        if( days >= MAX_RANGE_DAYS ) {
            throw new Error( `TRANCO-CAL-004: range of ${days + 1} days is longer than ${MAX_RANGE_DAYS}` )
        }
        const list = Array.from( { length: days + 1 }, ( _, index ) => TrancoCalendar.addDays( { day: from, count: index } ).day )

        return { days: list }
    }


    static monthOf( { day } ) {
        TrancoCalendar.#assertDay( { day, name: 'day' } )

        return { month: day.slice( 0, 7 ) }
    }


    static daysOfMonth( { month } ) {
        if( !TrancoCalendar.isMonth( { value: month } ).valid ) {
            throw new Error( `TRANCO-CAL-005: month must be YYYY-MM, got "${month}"` )
        }
        const [ year, number ] = month.split( '-' ).map( ( part ) => Number( part ) )
        const last = new Date( Date.UTC( year, number, 0 ) ).toISOString().slice( 0, 10 )
        const first = `${month}-01`
        const start = first < FIRST_LIST_DAY && last >= FIRST_LIST_DAY ? FIRST_LIST_DAY : first
        const { days } = TrancoCalendar.range( { from: start, to: last } )

        return { days, first: start, last }
    }


    static compact( { day } ) {
        TrancoCalendar.#assertDay( { day, name: 'day' } )

        return { text: day.replaceAll( '-', '' ) }
    }


    static #assertDay( { day, name } ) {
        if( !TrancoCalendar.isDay( { value: day } ).valid ) {
            throw new Error( `TRANCO-CAL-001: ${name} must be a calendar day YYYY-MM-DD, got "${day}"` )
        }
    }
}
