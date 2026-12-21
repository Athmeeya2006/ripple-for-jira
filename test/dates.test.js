import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, addWorkdays, daysBetween, isWorkday, makeCalendar, maxDay, minDay,
  toDay, todayUtc, weekday, workdaysBetween, DEFAULT_WORKDAYS,
} from '../src/core/dates.js';

// Week of reference: Monday 4 January 2027 to Sunday 10 January 2027.
const MON = '2027-01-04';
const WED = '2027-01-06';
const THU = '2027-01-07';
const FRI = '2027-01-08';
const SAT = '2027-01-09';
const SUN = '2027-01-10';
const NEXT_MON = '2027-01-11';

const SUN_TO_THU = [0, 1, 2, 3, 4];
const MON_TO_SAT = [1, 2, 3, 4, 5, 6];
const MON_WED_FRI = [1, 3, 5];

// Christmas 2027: Fri 24 and Mon 27 are off, 1 January 2028 falls on a Saturday.
const XMAS = makeCalendar({ holidays: ['2027-12-24', '2027-12-27', '2027-12-31', '2028-01-01'] });

// ---------------------------------------------------------------- toDay

const toDayCases = [
  ['a plain ISO day is kept', '2027-01-14', '2027-01-14'],
  ['a UTC timestamp late in the day keeps its day', '2027-01-04T23:10:00.000Z', '2027-01-04'],
  ['a +0530 Jira timestamp keeps the day it was written in', '2027-03-01T01:00:00.000+0530', '2027-03-01'],
  ['a -0800 Jira timestamp late in the evening keeps its written day', '2027-03-01T23:30:00.000-0800', '2027-03-01'],
  ['a +1400 timestamp on New Year\'s Eve stays in the old year', '2027-12-31T23:59:59.999+1400', '2027-12-31'],
  ['a space-separated date and time', '2027-01-04 10:00', '2027-01-04'],
  ['29 February in a leap year', '2028-02-29', '2028-02-29'],
  ['29 February 2000 (divisible by 400)', '2000-02-29', '2000-02-29'],
  ['30 February is rejected', '2027-02-30', null],
  ['29 February in a common year is rejected', '2027-02-29', null],
  ['29 February 1900 (divisible by 100) is rejected', '1900-02-29', null],
  ['31 April is rejected', '2027-04-31', null],
  ['month 13 is rejected', '2027-13-01', null],
  ['month 00 is rejected', '2027-00-10', null],
  ['day 00 is rejected', '2027-01-00', null],
  ['an impossible day inside a timestamp is rejected', '2027-02-30T10:00:00.000Z', null],
  ['null gives null', null, null],
  ['undefined gives null', undefined, null],
  ['an empty string gives null', '', null],
  ['text that is not a date gives null', 'next Tuesday', null],
];
for (const [name, input, expected] of toDayCases) {
  test(`toDay: ${name}`, () => assert.equal(toDay(input), expected));
}

test('toDay: a Date object gives its UTC day', () => {
  assert.equal(toDay(new Date(Date.UTC(2027, 0, 4, 23, 59))), '2027-01-04');
});

test('toDay: an epoch timestamp in milliseconds gives its UTC day', () => {
  assert.equal(toDay(Date.UTC(2027, 11, 31, 12)), '2027-12-31');
});

test('toDay: an invalid Date gives null', () => {
  assert.equal(toDay(new Date('nonsense')), null);
});

// ---------------------------------------------------------------- weekday and isWorkday

const weekdayCases = [[MON, 1], [SAT, 6], [SUN, 0], ['2028-02-29', 2], ['2027-12-31', 5]];
for (const [day, expected] of weekdayCases) {
  test(`weekday: ${day} is weekday ${expected}`, () => assert.equal(weekday(day), expected));
}

const isWorkdayCases = [
  ['a Monday is worked by default', MON, undefined, true],
  ['a Saturday is not worked by default', SAT, undefined, false],
  ['a Sunday is not worked by default', SUN, undefined, false],
  ['a Friday is not worked in a Sunday-Thursday week', FRI, SUN_TO_THU, false],
  ['a Sunday is worked in a Sunday-Thursday week', SUN, SUN_TO_THU, true],
  ['a Saturday is worked in a six-day week', SAT, MON_TO_SAT, true],
  ['a weekday holiday is not worked', '2027-12-24', XMAS, false],
  ['the day after a holiday is worked', '2027-12-28', XMAS, true],
  ['an empty weekday list falls back to Monday-Friday', MON, [], true],
];
for (const [name, day, workdays, expected] of isWorkdayCases) {
  test(`isWorkday: ${name}`, () => assert.equal(isWorkday(day, workdays), expected));
}

// ---------------------------------------------------------------- makeCalendar

test('makeCalendar: defaults to Monday-Friday with no holidays', () => {
  const c = makeCalendar();
  assert.deepEqual(c.days, DEFAULT_WORKDAYS);
  assert.equal(c.holidays.size, 0);
});

test('makeCalendar: an empty workdays list falls back to Monday-Friday', () => {
  assert.deepEqual(makeCalendar({ workdays: [] }).days, DEFAULT_WORKDAYS);
});

test('makeCalendar: holidays may be strings, {date} objects or timestamps; bad ones are dropped', () => {
  const c = makeCalendar({ holidays: ['2027-12-24', { date: '2027-12-27' }, '2027-12-31T00:00:00.000+0100', '2027-02-30', 'xmas', null, { name: 'no date' }] });
  assert.deepEqual([...c.holidays].sort(), ['2027-12-24', '2027-12-27', '2027-12-31']);
});

// ---------------------------------------------------------------- daysBetween and addDays

const calendarDayCases = [
  ['across New Year', '2027-12-31', '2028-01-01', 1],
  ['over the leap day', '2028-02-28', '2028-03-01', 2],
  ['over the end of February in a common year', '2027-02-28', '2027-03-01', 1],
  ['backwards is negative', '2027-01-14', MON, -10],
];
for (const [name, a, b, expected] of calendarDayCases) {
  test(`daysBetween: ${name}`, () => {
    assert.equal(daysBetween(a, b), expected);
    assert.equal(addDays(a, expected), b);
  });
}

test('addDays: a whole leap year is 366 days', () => {
  assert.equal(addDays('2028-01-01', 366), '2029-01-01');
  assert.equal(addDays('2028-03-01', -1), '2028-02-29');
});

// ---------------------------------------------------------------- addWorkdays

const addWorkdayCases = [
  ['Friday + 1 is Monday', FRI, 1, NEXT_MON],
  ['Monday - 1 is Friday', NEXT_MON, -1, FRI],
  ['0 rolls a Saturday forward to Monday', SAT, 0, NEXT_MON],
  ['0 rolls a Sunday forward to Monday', SUN, 0, NEXT_MON],
  ['0 leaves a working day alone', WED, 0, WED],
  ['Saturday + 1 is Monday', SAT, 1, NEXT_MON],
  ['Saturday - 1 is Friday', SAT, -1, FRI],
  ['Sunday - 1 is Friday', SUN, -1, FRI],
  ['Wednesday + 5 is next Wednesday', WED, 5, '2027-01-13'],
  ['Monday + 10 is two weeks on', MON, 10, '2027-01-18'],
  ['Friday - 5 is the Friday before', FRI, -5, '2027-01-01'],
  ['New Year\'s Eve + 1 crosses into the next year', '2027-12-31', 1, '2028-01-03'],
  ['the first Monday of a year - 1 crosses back', '2028-01-03', -1, '2027-12-31'],
  ['Monday 28 February 2028 + 1 is the leap day', '2028-02-28', 1, '2028-02-29'],
  ['Friday 26 February 2027 + 1 is 1 March', '2027-02-26', 1, '2027-03-01'],
  ['a fractional count is rounded (1.4 -> 1)', MON, 1.4, '2027-01-05'],
  ['a fractional count is rounded (1.6 -> 2)', MON, 1.6, WED],
];
for (const [name, day, n, expected] of addWorkdayCases) {
  test(`addWorkdays: ${name}`, () => assert.equal(addWorkdays(day, n), expected));
}

const holidayCases = [
  ['skips a run of holidays and a weekend', () => addWorkdays('2027-12-23', 1, XMAS), '2027-12-28'],
  ['0 rolls a holiday forward past the weekend and the next holiday', () => addWorkdays('2027-12-24', 0, XMAS), '2027-12-28'],
  ['a holiday on a Saturday costs no extra day', () => addWorkdays('2027-12-30', 1, makeCalendar({ holidays: ['2028-01-01'] })), '2027-12-31'],
  ['going back skips holidays too', () => addWorkdays('2027-12-28', -1, XMAS), '2027-12-23'],
  ['workdaysBetween drops weekday holidays', () => workdaysBetween('2027-12-23', '2027-12-28', XMAS), 1],
  ['workdaysBetween ignores a holiday that falls on a weekend', () => workdaysBetween('2027-12-30', '2028-01-03', makeCalendar({ holidays: ['2028-01-01'] })), 2],
  ['workdaysBetween ignores holidays outside the range', () => workdaysBetween(MON, FRI, XMAS), 4],
  ['workdaysBetween counts a holiday on the end day as not worked', () => workdaysBetween('2027-01-01', MON, makeCalendar({ holidays: [MON] })), 0],
  ['workdaysBetween does not count the start day either way', () => workdaysBetween(MON, '2027-01-05', makeCalendar({ holidays: [MON] })), 1],
];
for (const [name, run, expected] of holidayCases) {
  test(`holidays: ${name}`, () => assert.equal(run(), expected));
}

const customWeekCases = [
  ['Sunday-Thursday: Thursday + 1 is Sunday', () => addWorkdays(THU, 1, SUN_TO_THU), SUN],
  ['Sunday-Thursday: 0 rolls a Friday to Sunday', () => addWorkdays(FRI, 0, SUN_TO_THU), SUN],
  ['Sunday-Thursday: Sunday - 1 is Thursday', () => addWorkdays(SUN, -1, SUN_TO_THU), THU],
  ['Sunday-Thursday: Thursday to Sunday is one working day', () => workdaysBetween(THU, SUN, SUN_TO_THU), 1],
  ['six-day week: Friday + 1 is Saturday', () => addWorkdays(FRI, 1, MON_TO_SAT), SAT],
  ['six-day week: a week holds six working days', () => workdaysBetween(MON, NEXT_MON, MON_TO_SAT), 6],
  ['Monday-Wednesday-Friday: Monday + 2 is Friday', () => addWorkdays(MON, 2, MON_WED_FRI), FRI],
  ['a calendar object with a custom week and holidays', () => addWorkdays(THU, 1, makeCalendar({ workdays: SUN_TO_THU, holidays: [SUN] })), NEXT_MON],
];
for (const [name, run, expected] of customWeekCases) {
  test(`custom weeks: ${name}`, () => assert.equal(run(), expected));
}

// ---------------------------------------------------------------- workdaysBetween

const workdaysBetweenCases = [
  ['the same day is 0', MON, MON, 0],
  ['Friday to Monday is 1', FRI, NEXT_MON, 1],
  ['Monday to Friday is 4', MON, FRI, 4],
  ['Saturday to Monday is 1', SAT, NEXT_MON, 1],
  ['Monday to Saturday counts only the weekdays after Monday', MON, SAT, 4],
  ['two weeks forward is 10', MON, '2027-01-18', 10],
  ['two weeks back is -10', '2027-01-18', MON, -10],
  ['across New Year', '2027-12-31', '2028-01-03', 1],
  ['a whole 52-week year is 260', MON, '2028-01-03', 260],
];
for (const [name, a, b, expected] of workdaysBetweenCases) {
  test(`workdaysBetween: ${name}`, () => assert.equal(workdaysBetween(a, b), expected));
}

test('workdaysBetween: a weekend gap is zero working days in either direction', () => {
  // Compared with === so that a negative zero also passes.
  assert.ok(workdaysBetween(SAT, SUN) === 0);
  assert.ok(workdaysBetween(SUN, SAT) === 0);
  assert.ok(workdaysBetween(FRI, SAT) === 0);
});

// ---------------------------------------------------------------- maxDay, minDay, todayUtc

test('maxDay and minDay skip empty values and accept arrays', () => {
  assert.equal(maxDay('2027-01-04', null, '2027-02-01', undefined), '2027-02-01');
  assert.equal(minDay('2027-01-04', null, '2027-02-01'), '2027-01-04');
  assert.equal(maxDay(['2027-03-01', '2026-12-31'], '2027-01-01'), '2027-03-01');
  assert.equal(minDay(['2027-03-01', '2026-12-31'], '2027-01-01'), '2026-12-31');
});

test('maxDay and minDay give null when nothing is given', () => {
  assert.equal(maxDay(), null);
  assert.equal(minDay(null, undefined, ''), null);
});

test('todayUtc: gives the UTC day of the given moment', () => {
  assert.equal(todayUtc(new Date(Date.UTC(2027, 0, 4, 23, 30))), '2027-01-04');
  assert.match(todayUtc(), /^\d{4}-\d{2}-\d{2}$/);
});
