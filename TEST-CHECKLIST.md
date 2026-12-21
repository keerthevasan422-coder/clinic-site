# Landing page test checklist

**Last run:** 20 December 2026, after fixing the hidden success message and the endless "Booking…", and limiting Sunday slots, on `index.html` from the `refactor/extract-validation` branch (uncommitted changes included).

- `[x]` passed when run
- `[ ]` **FAIL**: ran and did not pass
- `[ ]` **NOT TESTED**: needs a person, a real device or the live site

**How it was run:** automated Chrome 159 and Firefox 156 on Windows. The page ran locally, with bookings going to the real `apps-script/booking/Code.gs` code on a fake sheet. Nothing was sent to the live sheet. "Phone" means a 390 × 844 screen simulated on a computer, not a real phone.

## Fix before launch

1. **Call and WhatsApp use a placeholder number**, `+91 0000000000`. The page also still shows `[PHONE]`, `[PIN]` and a placeholder address.

## 1. Form on a phone

- [x] No sideways scrolling
- [x] Confirm stays off until everything is filled in, and the hint names the next missing step
- [x] A short mobile number is refused; `98765 43210` is accepted
- [x] Buttons, fields and the consent row are at least 44 px tall and wide
- [x] A booking goes through, and the saved row matches the screen
- [x] "Book another appointment" clears the form, including consent
- [x] No JavaScript errors
- [ ] **FAIL** Field text is at least 16 px. It is 13 px, and iPhones usually zoom in on fields smaller than 16 px
- [ ] **NOT TESTED** Booking on a real Android phone
- [ ] **NOT TESTED** Booking on a real iPhone

## 2. Form on a desktop (1280 × 800)

- [x] No sideways scrolling
- [x] Confirm stays off until everything is filled in, and the hint names the next missing step
- [x] A booking goes through, and the saved row matches the screen
- [x] "Book another appointment" clears the form, including consent
- [x] No JavaScript errors
- [x] Sunday shows only slots from 9:30 AM to 12:00 PM, and other days show all 12 (Chrome, simulated date)
- [x] The booking script also refuses Sunday evening slots

## 3. Success and error messages

Checked on phone and desktop sizes.

- [x] Success shows an appointment ID, doctor, date and time
- [x] The whole success message is on screen without scrolling
- [x] Slot already taken: "Sorry, that slot was just booked. Please pick another time."
- [x] Booking service returns an error page: asks the patient to call the clinic
- [x] Connection drops during booking: asks the patient to call the clinic
- [x] Offline: shows the same message, and retrying works once back online
- [x] After every error above, the typed details are kept and Confirm works again
- [x] Pressing Confirm twice sends only one booking
- [ ] **FAIL** The page says only free slots are shown. Taken slots still appear, and the patient finds out only after pressing Confirm

## 4. Call and WhatsApp buttons

- [x] Visible and not covered by anything, on phone and desktop sizes
- [x] The bottom bar on phones does not hide the end of the page
- [ ] **FAIL** They use the clinic's real number
- [ ] **NOT TESTED** Call opens the dialler on a real phone (needs the real number)
- [ ] **NOT TESTED** WhatsApp opens a chat with the clinic (needs the real number)

## 5. Keyboard only

Checked in Chrome and Firefox.

- [x] The first Tab stop is "Skip to content"
- [x] Every Tab stop has a visible focus mark
- [x] Tab never lands on hidden items or the honeypot field
- [x] A whole booking can be made without a mouse
- [x] On a narrow screen, the menu opens and its links can be reached
- [ ] **FAIL** Focus stays on a time after choosing it with Enter. It is lost, although the next Tab still lands inside the form
- [x] Focus moves to the success message after booking
- [ ] **NOT TESTED** Booking with a screen reader (NVDA, TalkBack or VoiceOver)

## 6. Slow network

Phone size, using the DevTools throttling presets and an empty cache.

- [x] Slow 4G: first text within 5 seconds (0.7 s)
- [x] Slow 3G: first text within 5 seconds (2.5 s)
- [x] On both, "Booking…" shows while waiting, then success, and only one booking is sent
- [x] If no answer comes, the patient is asked to call the clinic after 25 seconds, and retrying works (normal speed, phone and desktop sizes)

## 7. Another browser (Firefox)

- [x] Desktop size: all the form checks in section 2 pass
- [x] Phone width: no sideways scrolling, and a booking goes through
- [x] Messages for a taken slot, an error page and a dropped connection work
- [x] Pressing Confirm twice sends only one booking
- [ ] **NOT TESTED** Offline message in Firefox
- [ ] **NOT TESTED** Safari (needs a Mac or iPhone)

The failures in sections 1 and 3 to 5 also happen in Firefox.

## 8. Lighthouse 13.9.1

Target: 90 or more in each category. Scores from three runs each, measured just before the Sunday change:

| | Performance | Accessibility | Best Practices | SEO |
|---|---|---|---|---|
| Mobile | 98, 100, 99 | 96 | 100 | 100 |
| Desktop | 100, 100, 99 | 96 | 100 | 100 |

- [x] Mobile: 90 or more in every category
- [x] Desktop: 90 or more in every category
- [ ] **FAIL** Text contrast is at least 4.5:1. These are slightly low, at 4.3 to 4.4: the WhatsApp buttons, "Meet your doctor", the doctor's role, the "Experience" and "Consultation hours" labels, and the form's step headings
- [ ] **NOT TESTED** Lighthouse on the live site. Performance may differ, because these runs used a server on the same computer

## 9. After going live

- [ ] **NOT TESTED** One real booking reaches the Google Sheet and the clinic gets the email. Mark it `cancelled` afterwards
