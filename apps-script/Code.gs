/**
 * Code.gs: saves clinic enquiries from the website into the "Enquiries" tab of this Google Sheet.
 *
 * Setup (once):
 *   1. In the sheet: Extensions → Apps Script. Paste this file over the empty Code.gs.
 *   2. Run setupSheet() once from the editor (it asks you to allow access to this spreadsheet).
 *   3. Project Settings → Script properties → add FORM_KEY = some random text.
 *      The website sends the same text with every enquiry.
 *   4. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone.
 *      Copy the /exec URL into the website.
 *
 * Columns (row 1 of "Enquiries"):
 *   id | created_at | status | name | phone | doctor | date | reason
 */

// ============================================================
// Settings
// ============================================================
const SHEET_NAME = 'Enquiries';
const HEADERS = ['id', 'created_at', 'status', 'name', 'phone', 'doctor', 'date', 'reason'];
const DOCTORS = ['Dr. Doctor Name', 'Dr. Second Doctor'];   // must match index.html
const MAX_DAYS_AHEAD = 30;                                  // how far ahead a preferred date may be
const LOCK_WAIT_MS = 10000;                                 // wait up to 10 s for other writers

// ============================================================
// doPost: the website sends an enquiry here (HTTP POST to the /exec URL)
// ============================================================
function doPost(e) {
  // 1. Read the body. The website sends JSON as text/plain (see the note in the lesson about CORS).
  let data;
  try {
    data = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return json_({ ok: false, error: 'Send the enquiry as JSON.' });
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return json_({ ok: false, error: 'Send the enquiry as a JSON object.' });
  }

  // 2. Shared form key, kept in Script Properties instead of in this code.
  const formKey = PropertiesService.getScriptProperties().getProperty('FORM_KEY');
  if (!formKey) return json_({ ok: false, error: 'The form is not set up yet (no FORM_KEY).' });
  if (data.key !== formKey) return json_({ ok: false, error: 'Unknown form.' });

  // 3. Honeypot: people never see the "website" field, bots fill it in.
  //    Reply exactly like a success so the bot learns nothing, but save nothing.
  if (data.website) {
    return json_({ ok: true, id: makeId_(new Date()) });
  }

  // 4. Validate and clean every field.
  const result = validate_(data, new Date());
  if (result.errors.length) {
    return json_({ ok: false, error: result.errors[0], errors: result.errors });
  }
  const v = result.values;

  // 5. Write the row while holding the lock, so two enquiries can't clash.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return json_({ ok: false, error: 'The clinic is busy right now. Please try again in a minute.' });
  }
  try {
    const sheet = getSheet_();
    const now = new Date();
    const id = makeId_(now);
    sheet.appendRow([
      id,
      now.toISOString(),
      'new',
      clean_(v.name),
      clean_(v.phone),
      clean_(v.doctor),
      clean_(v.date),
      clean_(v.reason),
    ]);
    return json_({ ok: true, id: id });
  } catch (err) {
    console.error('appendRow failed: ' + err.message);   // the message only, never the patient's details
    return json_({ ok: false, error: 'We could not save your enquiry. Please call the clinic.' });
  } finally {
    lock.releaseLock();   // always let the next writer in, even if appendRow failed
  }
}

// ============================================================
// doGet: a simple health check (open the /exec URL in a browser)
// ============================================================
// It deliberately returns no enquiries: this URL is public, and the sheet holds patient data.
function doGet() {
  return json_({ ok: true, service: 'clinic-enquiries' });
}

// ============================================================
// Helpers (a trailing _ makes a function private: it can't be run as a web-app or menu entry)
// ============================================================

// Turn an object into a JSON reply. Apps Script always answers HTTP 200, so "ok" carries success/failure.
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// Make one value safe to put in a cell.
function clean_(value) {
  let s = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')  // drop invisible control characters
    .trim()
    .slice(0, 500);                                                   // no giant cells
  // Formula-injection guard: a cell starting with = + - @ (or a tab / carriage return before one)
  // would run as a formula in Sheets, or in Excel after a CSV export. A leading ' makes it plain text.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return s;
}

// Check every field. Returns { errors: [...], values: {...} }.
function validate_(data, today) {
  const errors = [];

  const name = typeof data.name === 'string' ? data.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 80) errors.push("Enter the patient's full name (2–80 characters).");

  const phone = typeof data.phone === 'string' ? normalizePhone_(data.phone) : null;
  if (!phone) errors.push('Enter a valid 10-digit Indian mobile number.');

  if (!DOCTORS.includes(data.doctor)) errors.push('Choose a doctor from the list.');

  const date = typeof data.date === 'string' ? data.date : '';
  if (!isDateInRange_(date, today)) errors.push('Choose a date from today up to ' + MAX_DAYS_AHEAD + ' days ahead.');

  const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
  if (reason.length > 500) errors.push('Keep the reason under 500 characters.');

  return { errors: errors, values: { name: name, phone: phone, doctor: data.doctor, date: date, reason: reason } };
}

// Accepts 9876543210, 98765 43210, +91 98765 43210, 09876543210. Returns 10 digits or null.
function normalizePhone_(value) {
  const digits = value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

// "2026-12-20" must be a real date between today and today + MAX_DAYS_AHEAD.
function isDateInRange_(text, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getMonth() !== Number(m[2]) - 1) return false;            // rejects 2026-02-31
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const end = new Date(start);
  end.setDate(end.getDate() + MAX_DAYS_AHEAD);
  return d >= start && d <= end;
}

// ENQ-261219-K7Q2M: date + 5 random characters (no 0/O or 1/I, so it's easy to read out on the phone).
function makeId_(date) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  const ymd = String(date.getFullYear()).slice(2) +
    String(date.getMonth() + 1).padStart(2, '0') +
    String(date.getDate()).padStart(2, '0');
  return 'ENQ-' + ymd + '-' + code;
}

function getSheet_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) throw new Error('No tab named "' + SHEET_NAME + '" in this spreadsheet.');
  return sheet;
}

// ============================================================
// setupSheet: run ONCE by hand from the Apps Script editor
// ============================================================
// Writes the headers if they're missing, freezes row 1, and formats every column as plain text,
// so Sheets doesn't turn "2026-12-20" into a date or a phone number into a number.
function setupSheet() {
  const sheet = getSheet_();
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, sheet.getMaxRows(), HEADERS.length).setNumberFormat('@');
}
