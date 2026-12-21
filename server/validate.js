// server/validate.js: checks a booking sent by the browser. Never trust what the browser sends.
//
//   validateBooking(body) -> { errors, booking }   (errors is empty when the booking is fine)

'use strict';

// These must match DOCTORS, TIMES, DAYS_AHEAD and SUNDAY_CLOSES in index.html.
const DOCTORS = ['Dr. Doctor Name', 'Dr. Second Doctor'];
const TIMES = ['09:30', '09:45', '10:00', '10:30', '11:15', '12:00',
               '17:00', '17:30', '18:15', '19:00', '19:45', '20:15'];
const DAYS_AHEAD = 7;
const SUNDAY_CLOSES = '13:00';   // Sunday slots must start before this

// A Date -> "2026-12-19", using the server's local calendar. (server.js has its own copy.)
function ymd(date) {
  return date.getFullYear() + '-' +
    String(date.getMonth() + 1).padStart(2, '0') + '-' +
    String(date.getDate()).padStart(2, '0');
}

// Accepts 9876543210, 98765 43210, +91 98765 43210, 09876543210. Returns 10 digits or null.
function normalizeMobile(value) {
  const digits = value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

function validateBooking(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { errors: ['The booking must be a JSON object'] };
  }
  const errors = [];

  const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80) errors.push("Enter the patient's full name (2–80 characters).");

  const mobile = typeof body.mobile === 'string' ? normalizeMobile(body.mobile) : null;
  if (!mobile) errors.push('Enter a valid 10-digit Indian mobile number.');

  if (!DOCTORS.includes(body.doctor)) errors.push('Choose a doctor from the list.');
  if (!TIMES.includes(body.time)) errors.push('Choose a time slot from the list.');

  // Only today and the next DAYS_AHEAD - 1 days can be booked.
  const allowedDates = [];
  for (let i = 0; i < DAYS_AHEAD; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    allowedDates.push(ymd(d));
  }
  if (!allowedDates.includes(body.date)) {
    errors.push('Choose a date within the next week.');
  } else if (TIMES.includes(body.time) && body.time >= SUNDAY_CLOSES && new Date(body.date).getUTCDay() === 0) {
    errors.push('The clinic closes at 1 PM on Sundays. Pick a morning slot.');   // a plain "2027-01-03" is read as UTC, so ask for the UTC weekday
  } else if (body.date === allowedDates[0] && TIMES.includes(body.time)) {
    const now = new Date();
    const nowHHMM = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    if (body.time <= nowHHMM) errors.push('That time has already passed today. Pick a later slot.');
  }

  // Only a real true counts: "false", "yes" and 1 are not consent.
  if (body.consent !== true) errors.push('Please agree to the clinic using your details for this booking.');

  return { errors, booking: { doctor: body.doctor, date: body.date, time: body.time, name, mobile } };
}

module.exports = validateBooking;
