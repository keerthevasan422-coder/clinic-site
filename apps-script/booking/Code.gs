/**
 * Code.gs: saves appointments from index.html into the "Appointments" tab of this Google Sheet.
 *
 * Setup (once):
 *   1. In the Google Sheet: Extensions → Apps Script. Paste this file over the empty Code.gs and save.
 *   2. Choose "setupSheet" in the toolbar, click Run, and allow access. It creates the
 *      "Appointments" and "Dashboard" tabs. It's safe to run again: bookings are kept.
 *   3. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone.
 *   4. Copy the /exec URL into index.html.
 *   5. Optional Telegram alert for each booking: Project Settings (gear icon) → Script Properties →
 *      add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Then choose "testTelegram" and click Run.
 *      The alert holds the name, doctor, date and the last 4 digits of the mobile only.
 *
 * Telegram alert, if it fails: the booking is still saved and the patient still sees their ID.
 * The failure is logged under Executions with the booking ID and reason, never the token.
 * Apps Script can't set a timeout on UrlFetchApp, so if Telegram is slow the patient waits for it.
 *
 * After changing this code: run setupSheet again (Google also asks for any new permission), then
 * Deploy → Manage deployments → Edit → Version: New version.
 * That keeps the same /exec URL.
 *
 * To cancel a booking, choose "cancelled" in its status column: the slot becomes free again.
 * "spam" frees the slot too.
 */

// ---------- Settings: DOCTORS, TIMES, DAYS_AHEAD and SUNDAY_CLOSES must match index.html ----------
const SHEET_NAME = 'Appointments';
const HEADERS = ['id', 'created_at', 'status', 'doctor', 'date', 'time', 'name', 'mobile'];
const STATUSES = ['new', 'contacted', 'booked', 'done', 'spam', 'cancelled'];
const FREE_STATUSES = ['cancelled', 'spam'];   // bookings with these don't hold their slot
const DASHBOARD_NAME = 'Dashboard';
const DOCTORS = ['Dr. Doctor Name', 'Dr. Second Doctor'];
const TIMES = ['09:30', '09:45', '10:00', '10:30', '11:15', '12:00',
               '17:00', '17:30', '18:15', '19:00', '19:45', '20:15'];
const DAYS_AHEAD = 7;                 // today + the next 6 days
const SUNDAY_CLOSES = '13:00';        // Sunday slots must start before this
const MAX_UPCOMING_PER_MOBILE = 4;    // one number can't fill the whole calendar
const TIMEZONE = 'Asia/Kolkata';
const LOCK_WAIT_MS = 10000;

// ---------- POST: the website books a slot ----------
function doPost(e) {
  let data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Send the booking as JSON.' });
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return json_({ ok: false, error: 'Send the booking as a JSON object.' });
  }

  const now = new Date();

  // Honeypot: only bots fill in "website". Reply like a success, but save nothing.
  if (data.website) return json_({ ok: true, id: makeId_(today_(now)) });

  const result = validate_(data, now);
  if (result.error) return json_({ ok: false, error: result.error });
  const b = result.booking;

  // One booking at a time, so two patients can't get the same slot.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return json_({ ok: false, error: 'The clinic is busy right now. Please try again in a minute.' });
  }
  let id;
  try {
    const sheet = getSheet_();
    const rows = readBookings_(sheet);
    const active = rows.filter((r) => !FREE_STATUSES.includes(r.status.trim().toLowerCase()));

    if (active.some((r) => r.doctor === b.doctor && r.date === b.date && r.time === b.time)) {
      return json_({ ok: false, error: 'Sorry, that slot was just booked. Please pick another time.' });
    }
    const upcoming = active.filter((r) => r.mobile === b.mobile && r.date >= today_(now));
    if (upcoming.length >= MAX_UPCOMING_PER_MOBILE) {
      return json_({ ok: false, error: 'This number already has several bookings. Please call the clinic.' });
    }

    do { id = makeId_(b.date); } while (rows.some((r) => r.id === id));

    const rowNumber = sheet.getLastRow() + 1;
    if (rowNumber > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 100);
    sheet.getRange(rowNumber, 1, 1, HEADERS.length)
      .setNumberFormat('@')   // plain text: keeps "2026-12-20" and "09:30" exactly as written
      .setValues([[id, timestamp_(now), 'new', b.doctor, b.date, b.time, safeText_(b.name), b.mobile]]);
    SpreadsheetApp.flush();   // finish writing before the next booking reads the sheet
  } catch (err) {
    console.error('Booking failed: ' + err.message);   // never log patient details
    return json_({ ok: false, error: 'We could not save your booking. Please call the clinic.' });
  } finally {
    lock.releaseLock();
  }

  // The booking is saved and the lock is free: a slow or failed email or Telegram message can't undo it
  // or hold others up. Both helpers catch their own errors, so the patient always gets ok: true here.
  notifyClinic_(id, b);
  sendTelegramAlert_(id, b);
  return json_({ ok: true, id: id });
}

// ---------- GET: health check. It never returns bookings, because this URL is public ----------
function doGet() {
  return json_({ ok: true, service: 'clinic-appointments' });
}

// ---------- Run once by hand from the editor ----------
function setupSheet() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  book.setSpreadsheetTimeZone(TIMEZONE);   // so TODAY() in the Dashboard means today in India

  const sheet = book.getSheetByName(SHEET_NAME) || book.insertSheet(SHEET_NAME);
  sheet.getRange(1, 1, sheet.getMaxRows(), HEADERS.length).setNumberFormat('@');
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);

  // Dropdown on the status column
  const bodyRows = sheet.getMaxRows() - 1;
  const dropdown = SpreadsheetApp.newDataValidation()
    .requireValueInList(STATUSES, true).setAllowInvalid(false).build();
  sheet.getRange(2, HEADERS.indexOf('status') + 1, bodyRows, 1).setDataValidation(dropdown);

  // Highlight "new" rows. This replaces any other conditional formatting on the tab.
  const highlight = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=$C2="new"').setBackground('#fff2cc')
    .setRanges([sheet.getRange(2, 1, bodyRows, HEADERS.length)]).build();
  sheet.setConditionalFormatRules([highlight]);

  setupDashboard_(book);
}

// Live counts. created_at starts with the date, so today's enquiries begin with "2026-12-20".
function setupDashboard_(book) {
  const board = book.getSheetByName(DASHBOARD_NAME) || book.insertSheet(DASHBOARD_NAME);
  const rows = [
    ['Enquiries today', '=COUNTIF(' + SHEET_NAME + '!B:B, TEXT(TODAY(), "yyyy-mm-dd") & "*")'],
    ['', ''],
    ['Status', 'Count'],
  ].concat(STATUSES.map((status) => [status, '=COUNTIF(' + SHEET_NAME + '!C:C, "' + status + '")']));
  board.getRange(1, 1, rows.length, 2).setValues(rows);
  board.getRange(1, 1, 1, 2).setFontWeight('bold');
  board.getRange(3, 1, 1, 2).setFontWeight('bold');
}

// ---------- Helpers (the trailing _ makes them private) ----------

// Apps Script always answers HTTP 200, so "ok" says whether the booking worked.
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function getSheet_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) throw new Error('No "' + SHEET_NAME + '" tab. Run setupSheet first.');
  return sheet;
}

// Email the owner of this script. It never throws, because the booking is already saved.
// The patient's name and mobile stay in the sheet, not in the email.
function notifyClinic_(id, b) {
  try {
    MailApp.sendEmail({
      to: Session.getEffectiveUser().getEmail(),   // the account that deployed the web app
      subject: 'New appointment ' + id,
      body: b.doctor + '\n' + b.date + ' at ' + b.time + '\n\nOpen the sheet for the patient details:\n' +
        SpreadsheetApp.getActiveSpreadsheet().getUrl(),
    });
  } catch (err) {
    console.error('Email failed for ' + id + ': ' + err.message);   // see Apps Script → Executions
  }
}

// "New enquiry: Asha Rao, Dr. Doctor Name, 2026-12-30 (mobile ending 3210)". Only the last 4 digits.
function telegramText_(b) {
  return 'New enquiry: ' + b.name + ', ' + b.doctor + ', ' + b.date + ' (mobile ending ' + b.mobile.slice(-4) + ')';
}

// Send the Telegram alert. Returns true when Telegram accepted it. It never throws, because the
// booking is already saved. Settings live in Script Properties (Apps Script has no environment
// variables): TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. If either is missing, alerts are off.
function sendTelegramAlert_(id, b) {
  const props = PropertiesService.getScriptProperties();
  const token = (props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const chatId = (props.getProperty('TELEGRAM_CHAT_ID') || '').trim();
  if (!token || !chatId) return false;

  try {
    const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      // Plain text (no parse_mode), so a name with * or _ or < can't break the message
      payload: JSON.stringify({ chat_id: chatId, text: telegramText_(b) }),
      muteHttpExceptions: true,   // a 4xx/5xx comes back as a response instead of an error
    });
    const status = res.getResponseCode();
    if (status === 200) return true;
    let detail = '';
    try { detail = String(JSON.parse(res.getContentText()).description || ''); } catch (e) { /* not JSON */ }
    console.error('Telegram alert failed for ' + id + ': HTTP ' + status + (detail ? ' (' + hideToken_(detail, token) + ')' : ''));
    return false;
  } catch (err) {
    // UrlFetchApp's error text can quote the URL, and the URL holds the token: hide it
    console.error('Telegram alert failed for ' + id + ': ' + hideToken_(String(err && err.message), token));
    return false;
  }
}

function hideToken_(text, token) {
  return text.split(token).join('[token hidden]').slice(0, 200);
}

// Run by hand from the editor to check the Telegram settings. Sends a made-up booking, no patient data.
function testTelegram() {
  const sent = sendTelegramAlert_('TEST', { name: 'Test Patient', doctor: DOCTORS[0], date: today_(new Date()), mobile: '0000000000' });
  console.log(sent ? 'Telegram test message sent.' : 'Not sent: check TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Script Properties, and the log above.');
}

// Every saved row as an object: { id, created_at, status, doctor, ... }
function readBookings_(sheet) {
  const count = sheet.getLastRow() - 1;
  if (count < 1) return [];
  return sheet.getRange(2, 1, count, HEADERS.length).getDisplayValues().map((row) => {
    const record = {};
    HEADERS.forEach((header, i) => { record[header] = row[i]; });
    return record;
  });
}

function validate_(data, now) {
  const name = typeof data.name === 'string' ? data.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80) return { error: "Enter the patient's full name (2–80 characters)." };

  const mobile = typeof data.mobile === 'string' ? normalizeMobile_(data.mobile) : null;
  if (!mobile) return { error: 'Enter a valid 10-digit Indian mobile number.' };

  if (!DOCTORS.includes(data.doctor)) return { error: 'Choose a doctor from the list.' };
  if (!TIMES.includes(data.time)) return { error: 'Choose a time slot from the list.' };

  const allowedDates = [];
  for (let i = 0; i < DAYS_AHEAD; i++) {
    allowedDates.push(today_(new Date(now.getTime() + i * 24 * 60 * 60 * 1000)));
  }
  if (!allowedDates.includes(data.date)) return { error: 'Choose a date within the next week.' };
  // A plain "2027-01-03" is read as UTC, so ask for the UTC weekday
  if (data.time >= SUNDAY_CLOSES && new Date(data.date).getUTCDay() === 0) {
    return { error: 'The clinic closes at 1 PM on Sundays. Pick a morning slot.' };
  }
  if (data.date === allowedDates[0] && data.time <= Utilities.formatDate(now, TIMEZONE, 'HH:mm')) {
    return { error: 'That time has already passed today. Pick a later slot.' };
  }

  // Only a real true counts: "false", "yes" and 1 are not consent.
  if (data.consent !== true) return { error: 'Please agree to the clinic using your details for this booking.' };

  return { booking: { doctor: data.doctor, date: data.date, time: data.time, name: name, mobile: mobile } };
}

// Accepts 9876543210, 98765 43210, +91 98765 43210, 09876543210. Returns 10 digits or null.
function normalizeMobile_(value) {
  const digits = value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

// A name starting with = + - @ could run as a formula in Sheets or Excel. A leading ' makes it text.
function safeText_(text) {
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

// Date -> "2026-12-19" on the clinic's calendar
function today_(date) {
  return Utilities.formatDate(date, TIMEZONE, 'yyyy-MM-dd');
}

// Date -> "2026-12-19T18:58:50+05:30" (clinic time)
function timestamp_(date) {
  return Utilities.formatDate(date, TIMEZONE, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

// APT-261219-K7Q2M: the appointment date + 5 random characters
function makeId_(ymd) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return 'APT-' + ymd.slice(2).replace(/-/g, '') + '-' + code;
}
