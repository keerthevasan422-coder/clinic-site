// server/validate.test.js: tests for validate.js.
//
//   Run from the clinic-site folder:   node --test server/validate.test.js
//
// Most tests are rows in a table. To add a case, add a row.

'use strict';
const { test, describe, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const validateBooking = require('./validate.js');

const NOT_AN_OBJECT = 'The booking must be a JSON object';
const BAD_NAME = "Enter the patient's full name (2–80 characters).";
const BAD_MOBILE = 'Enter a valid 10-digit Indian mobile number.';
const BAD_DOCTOR = 'Choose a doctor from the list.';
const BAD_TIME = 'Choose a time slot from the list.';
const BAD_DATE = 'Choose a date within the next week.';
const TIME_PASSED = 'That time has already passed today. Pick a later slot.';
const SUNDAY_CLOSED = 'The clinic closes at 1 PM on Sundays. Pick a morning slot.';
const NO_CONSENT = 'Please agree to the clinic using your details for this booking.';

// The clock is frozen at noon on 28 Dec 2026, so bookable dates are 2026-12-28 to 2027-01-03.
const NOW = new Date(2026, 11, 28, 12, 0);
before(() => mock.timers.enable({ apis: ['Date'], now: NOW }));
after(() => mock.timers.reset());

// A valid booking. Each row below changes only the fields it is about.
const SAVED = { name: 'Asha Rao', mobile: '9876543210', doctor: 'Dr. Doctor Name', date: '2026-12-30', time: '10:00' };
const GOOD = { ...SAVED, consent: true };   // consent is checked, but not part of the saved booking

// Row: [test name, fields to change, the one error expected]
function rejects(rows) {
  for (const [name, change, error] of rows) {
    test(name, () => {
      assert.deepEqual(validateBooking({ ...GOOD, ...change }).errors, [error]);
    });
  }
}

// Row: [test name, fields to change, how those fields should be saved]
function accepts(rows) {
  for (const [name, change, saved] of rows) {
    test(name, () => {
      assert.deepEqual(validateBooking({ ...GOOD, ...change }), { errors: [], booking: { ...SAVED, ...saved } });
    });
  }
}

describe('mobile number', () => {
  accepts([
    ['accepts a plain 10-digit number',              { mobile: '9876543210' },      { mobile: '9876543210' }],
    ['removes spaces from the number',               { mobile: ' 98765 43210 ' },   { mobile: '9876543210' }],
    ['removes dashes from the number',               { mobile: '98765-43210' },     { mobile: '9876543210' }],
    ['removes a +91 prefix',                         { mobile: '+91 98765 43210' }, { mobile: '9876543210' }],
    ['removes a leading 0',                          { mobile: '09876543210' },     { mobile: '9876543210' }],
    ['keeps 91 when it is part of a 10-digit number', { mobile: '9198765432' },     { mobile: '9198765432' }],
    ['accepts a number that starts with 6',          { mobile: '6000000000' },      { mobile: '6000000000' }],
  ]);
  rejects([
    ['rejects a 9-digit number',                     { mobile: '987654321' },       BAD_MOBILE],
    ['rejects an 11-digit number',                   { mobile: '98765432101' },     BAD_MOBILE],
    ['rejects a number that starts with 5',          { mobile: '5876543210' },      BAD_MOBILE],
    ['rejects a number that starts with 5 after +91', { mobile: '+91 5876543210' }, BAD_MOBILE],
    ['rejects a 0091 prefix',                        { mobile: '00919876543210' },  BAD_MOBILE],
    ['rejects a +1 country code',                    { mobile: '+1 9876543210' },   BAD_MOBILE],
    ['rejects two numbers in one field',             { mobile: '9876543210 / 9123456789' }, BAD_MOBILE],
    ['rejects Hindi digits',                         { mobile: '९८७६५४३२१०' },      BAD_MOBILE],
    ['rejects an empty mobile number',               { mobile: '' },                BAD_MOBILE],
    ['rejects a missing mobile number',              { mobile: undefined },         BAD_MOBILE],
    ['rejects a mobile sent as a number, not text',  { mobile: 9876543210 },        BAD_MOBILE],
    ['rejects a mobile sent as an array',            { mobile: ['9876543210'] },    BAD_MOBILE],
  ]);
});

describe('patient name', () => {
  accepts([
    ['accepts a 2-character name',                   { name: 'Al' },                { name: 'Al' }],
    ['accepts an 80-character name',                 { name: 'x'.repeat(80) },      { name: 'x'.repeat(80) }],
    ['tidies extra spaces and line breaks',          { name: '  Asha \n  Rao ' },   { name: 'Asha Rao' }],
    ['accepts a Tamil name',                         { name: 'ஆஷா' },               { name: 'ஆஷா' }],
    ['accepts a name with an apostrophe',            { name: "D'Souza" },           { name: "D'Souza" }],
  ]);
  rejects([
    ['rejects an empty name',                        { name: '' },                  BAD_NAME],
    ['rejects a 1-character name',                   { name: 'A' },                 BAD_NAME],
    ['does not count outer spaces towards the length', { name: '  A  ' },           BAD_NAME],
    ['rejects a name made only of spaces',           { name: '     ' },             BAD_NAME],
    ['rejects an 81-character name',                 { name: 'x'.repeat(81) },      BAD_NAME],
    ['rejects a missing name',                       { name: undefined },           BAD_NAME],
    ['rejects a name sent as an object',             { name: { $ne: null } },       BAD_NAME],
  ]);
});

describe('doctor', () => {
  accepts([
    ['accepts the second doctor on the list',        { doctor: 'Dr. Second Doctor' }, { doctor: 'Dr. Second Doctor' }],
  ]);
  rejects([
    ['rejects a doctor who is not on the list',      { doctor: 'Dr. Nobody' },      BAD_DOCTOR],
    ['rejects a doctor name in the wrong case',      { doctor: 'dr. doctor name' }, BAD_DOCTOR],
    ['rejects a file path as the doctor',            { doctor: '../../etc/passwd' }, BAD_DOCTOR],
    ['rejects a missing doctor',                     { doctor: undefined },         BAD_DOCTOR],
  ]);
});

describe('date', () => {
  accepts([
    ['accepts today',                                { date: '2026-12-28', time: '17:00' }, { date: '2026-12-28', time: '17:00' }],
    ['accepts the last bookable day',                { date: '2027-01-03' },        { date: '2027-01-03' }],
  ]);
  rejects([
    ['rejects the day after the last bookable day',  { date: '2027-01-04' },        BAD_DATE],
    ['rejects yesterday',                            { date: '2026-12-27' },        BAD_DATE],
    ['rejects 30 February',                          { date: '2026-02-30' },        BAD_DATE],
    ['rejects month 13',                             { date: '2026-13-01' },        BAD_DATE],
    ['rejects a date written day first',             { date: '30-12-2026' },        BAD_DATE],
    ['rejects a date with a time attached',          { date: '2026-12-30T10:00:00Z' }, BAD_DATE],
    ['rejects a date with a trailing space',         { date: '2026-12-30 ' },       BAD_DATE],
    ['rejects the word "tomorrow"',                  { date: 'tomorrow' },          BAD_DATE],
    ['rejects an empty date',                        { date: '' },                  BAD_DATE],
    ['rejects a missing date',                       { date: undefined },           BAD_DATE],
    ['rejects a date sent as an array',              { date: ['2026-12-30'] },      BAD_DATE],
  ]);
});

describe('time slot', () => {
  accepts([
    ['accepts the last Sunday slot, 12:00',          { date: '2027-01-03', time: '12:00' }, { date: '2027-01-03', time: '12:00' }],
    ['accepts an evening slot on Saturday',          { date: '2027-01-02', time: '17:00' }, { date: '2027-01-02', time: '17:00' }],
  ]);
  rejects([
    ['rejects a slot that has passed today',         { date: '2026-12-28', time: '11:15' }, TIME_PASSED],
    ['rejects a slot that starts right now',         { date: '2026-12-28', time: '12:00' }, TIME_PASSED],
    ['rejects an evening slot on Sunday',            { date: '2027-01-03', time: '17:00' }, SUNDAY_CLOSED],
    ['rejects a time that is not on the list',       { time: '10:01' },             BAD_TIME],
    ['rejects a time without its leading zero',      { time: '9:30' },              BAD_TIME],
    ['rejects a missing time',                       { time: undefined },           BAD_TIME],
  ]);
});

describe('consent', () => {
  accepts([
    ['accepts consent: true without saving it',      { consent: true },             {}],
  ]);
  rejects([
    ['rejects consent: false',                       { consent: false },            NO_CONSENT],
    ['rejects missing consent',                      { consent: undefined },        NO_CONSENT],
    ['rejects consent: null',                        { consent: null },             NO_CONSENT],
    ['rejects the text "true" as consent',           { consent: 'true' },           NO_CONSENT],
    ['rejects the text "false" as consent',          { consent: 'false' },          NO_CONSENT],
    ['rejects the text "on" as consent',             { consent: 'on' },             NO_CONSENT],
    ['rejects the number 1 as consent',              { consent: 1 },                NO_CONSENT],
    ['rejects an array as consent',                  { consent: [true] },           NO_CONSENT],
  ]);
});

describe('whole booking', () => {
  for (const [kind, body] of [['null', null], ['undefined', undefined], ['an empty array', []], ['an array holding a booking', [GOOD]],
    ['text', 'text'], ['a number', 42], ['a boolean', true]]) {
    test(`rejects ${kind} instead of a booking object`, () => {
      assert.deepEqual(validateBooking(body), { errors: [NOT_AN_OBJECT] });
    });
  }

  test('reports every problem at once, in a fixed order', () => {
    assert.deepEqual(validateBooking({}).errors, [BAD_NAME, BAD_MOBILE, BAD_DOCTOR, BAD_TIME, BAD_DATE, NO_CONSENT]);
  });

  test('drops fields it does not know', () => {
    const { booking } = validateBooking({ ...GOOD, id: 'APT-FAKE', createdAt: 'x', admin: true });
    assert.deepEqual(booking, SAVED);
  });

  test('ignores values hidden inside "__proto__"', () => {
    const body = JSON.parse(`{"__proto__": ${JSON.stringify(GOOD)}}`);
    assert.equal(validateBooking(body).errors.length, 6);
  });
});

// What the code does TODAY, not necessarily what you want. If you tighten a rule, update its row.
describe('currently allowed', () => {
  accepts([
    ['leaves a filled honeypot for server.js to catch', { website: 'http://spam.example' }, {}],
    ['allows HTML in a name',                        { name: '<script>alert(1)</script>' }, { name: '<script>alert(1)</script>' }],
    ['allows a spreadsheet formula as a name',       { name: '=1+1' },              { name: '=1+1' }],
    ['allows a name made only of digits',            { name: '12345' },             { name: '12345' }],
    ['allows a name made only of invisible characters', { name: '\u200b\u200b' },   { name: '\u200b\u200b' }],
    ['ignores letters inside a mobile number',       { mobile: '98765abc43210' },   { mobile: '9876543210' }],
  ]);
});
