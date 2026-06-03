/**
 * Rezervační app — Apps Script backend.
 *
 * Deploy:
 *   1. https://script.google.com → New project, paste this file.
 *   2. Top of file: vlož SPREADSHEET_ID a SHEET_NAME (nebo nech GID).
 *   3. Deploy → New deployment → Web app
 *      - Execute as: Me
 *      - Who has access: Anyone
 *   4. Authorize, zkopíruj /exec URL, vlož ji do index.html jako API_URL.
 *
 * Struktura listu:
 *   řádek 1 = volný (warning / hlavička)
 *   řádek 2 = datum (mergnutá buňka, hodnota v první buňce sloupce daného dne)
 *   řádek 3 = čas slotu (každý sloupec se časem = jeden slot)
 *   řádky 4–13 = 10 míst (příjmení = obsazeno, prázdné = volné)
 *
 * Datum a čas v sheetu mohou být buď text, nebo Date objekty (Sheets formátuje).
 * Tento kód oboje zvládne.
 */

const SPREADSHEET_ID = '1uTv8ByjQTTuJ1J_Lto3co9DkIE-C9jZqaHxyio4RMRo';
const SHEET_GID = 1872118314;       // používá se k vyhledání listu podle GID
const SEATS_PER_SLOT = 10;
const STRUCTURE_SEARCH_ROWS = 12;   // hledat řádek s daty v prvních N řádcích
const CACHE_KEY = 'slots_v1';
const CACHE_TTL_SECONDS = 60;

/* Resend pro potvrzovací emaily.
 * API klíč drž jako Script Property (Project Settings → Script properties → add):
 *   RESEND_API_KEY = re_...
 * Bez property se prostě emaily neposílají (booking funguje dál). */
const FROM_EMAIL = 'Myšák Rezervace <rezervace@sberatelskekarty.ambi.cz>';
const EMAIL_SUBJECT = 'Potvrzení rezervace · Myšák';
const SITE_URL = 'https://mysak.kedlubna.com';

/* ───────── HTTP endpoints ───────── */

function doGet(e) {
  const t0 = Date.now();
  try {
    const cache = CacheService.getScriptCache();
    const cached = cache.get(CACHE_KEY);
    if (cached) {
      const obj = JSON.parse(cached);
      obj.cached = true;
      obj.serverMs = Date.now() - t0;
      return ContentService
        .createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
    }
    const slots = readSlots_();
    const obj = { ok: true, slots: slots, seatsPerSlot: SEATS_PER_SLOT };
    cache.put(CACHE_KEY, JSON.stringify(obj), CACHE_TTL_SECONDS);
    obj.cached = false;
    obj.serverMs = Date.now() - t0;
    return ContentService
      .createTextOutput(JSON.stringify(obj))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'Server je vytížený, zkus to znovu.' });
  }
  try {
    const body = JSON.parse(e.postData.contents);
    const col = Number(body.col);              // 1-based column index slotu
    const surname = String(body.surname || '').trim();
    const email = String(body.email || '').trim();
    const count = Number(body.count);
    const dateLabel = String(body.date || '');
    const timeLabel = String(body.time || '');

    if (!surname) throw new Error('Chybí příjmení.');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Neplatný email.');
    if (!Number.isInteger(count) || count < 1) throw new Error('Neplatný počet míst.');
    if (!Number.isInteger(col) || col < 1) throw new Error('Neplatný slot.');

    const sheet = getSheet_();
    const struct = findStructure_(sheet);
    // ověř, že sloupec stále odpovídá danému slotu (proti přejmenování / posunu)
    const slotDate = formatDate_(sheet.getRange(struct.dateRow, findDateCol_(sheet, col, struct.dateRow)).getValue());
    const slotTime = formatTime_(sheet.getRange(struct.timeRow, col).getValue());
    if (slotDate !== dateLabel || slotTime !== timeLabel) {
      throw new Error('Slot se mezitím změnil, načti stránku znovu.');
    }

    // přečti aktuální obsazení sloupce
    const range = sheet.getRange(struct.firstSeatRow, col, SEATS_PER_SLOT, 1);
    const values = range.getValues(); // [[val], ...]
    const emptyIdx = [];
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0]).trim() === '') emptyIdx.push(i);
    }
    if (count > emptyIdx.length) {
      throw new Error('Volných míst je už jen ' + emptyIdx.length + '.');
    }

    // zapiš příjmení do prvních N volných buněk
    for (let i = 0; i < count; i++) {
      values[emptyIdx[i]][0] = surname;
    }
    range.setValues(values);
    SpreadsheetApp.flush();
    CacheService.getScriptCache().remove(CACHE_KEY);

    const emailResult = sendConfirmationEmail_({
      to: email,
      date: dateLabel,
      time: timeLabel,
      surname: surname,
      count: count,
    });

    return jsonResponse_({
      ok: true,
      reservation: {
        date: dateLabel,
        time: timeLabel,
        surname: surname,
        count: count,
        email: email,
      },
      emailStatus: emailResult.status,
      emailDebug: emailResult,
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ───────── helpers ───────── */

function getSheet_() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheets = ss.getSheets();
  for (let i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === SHEET_GID) return sheets[i];
  }
  // fallback — první list
  return sheets[0];
}

function readSlots_() {
  const sheet = getSheet_();
  const lastCol = sheet.getLastColumn();
  if (lastCol < 1) return [];

  const struct = findStructure_(sheet);
  const dateRow = sheet.getRange(struct.dateRow, 1, 1, lastCol).getValues()[0];
  const timeRow = sheet.getRange(struct.timeRow, 1, 1, lastCol).getValues()[0];
  const seatBlock = sheet.getRange(struct.firstSeatRow, 1, SEATS_PER_SLOT, lastCol).getValues();

  let currentDate = '';
  const slots = [];

  for (let c = 0; c < lastCol; c++) {
    const dateStr = formatDate_(dateRow[c]);
    if (dateStr) currentDate = dateStr;

    const timeStr = formatTime_(timeRow[c]);
    if (!timeStr) continue;
    if (!currentDate) continue;

    let occupied = 0;
    for (let r = 0; r < SEATS_PER_SLOT; r++) {
      if (String(seatBlock[r][c]).trim() !== '') occupied++;
    }
    slots.push({
      col: c + 1,
      date: currentDate,
      time: timeStr,
      free: SEATS_PER_SLOT - occupied,
      total: SEATS_PER_SLOT,
    });
  }
  return slots;
}

/** Najdi řádek s daty (s nejvíc Date hodnotami v prvních N řádcích). Time row = +1, seats = +2..+11. */
function findStructure_(sheet) {
  const lastCol = sheet.getLastColumn();
  const lastRow = sheet.getLastRow();
  const limit = Math.min(STRUCTURE_SEARCH_ROWS, lastRow);
  if (lastCol < 1 || limit < 1) {
    throw new Error('Tabulka je prázdná.');
  }
  const values = sheet.getRange(1, 1, limit, lastCol).getValues();

  // Pozor: Apps Script vrací i ČASY jako Date objekty (epoch 1899-12-30 + h:m).
  // Filtrujeme jen "skutečná data" (rok ≥ 1990) ať se nesplet s časovým řádkem.
  let bestRow = -1, bestCount = 0;
  for (let r = 0; r < values.length; r++) {
    let count = 0;
    for (let c = 0; c < values[r].length; c++) {
      const v = values[r][c];
      if (v instanceof Date && v.getFullYear() >= 1990) count++;
      else if (typeof v === 'string' && /^\d{1,2}\.\s*\d{1,2}\.\s*\d{2,4}$/.test(v.trim())) count++;
    }
    if (count > bestCount) { bestCount = count; bestRow = r; }
  }
  if (bestRow < 0) {
    throw new Error('V tabulce nelze najít řádek s daty.');
  }
  return {
    dateRow: bestRow + 1,                      // 1-based pro getRange
    timeRow: bestRow + 2,
    firstSeatRow: bestRow + 3,
    lastSeatRow: bestRow + 2 + SEATS_PER_SLOT, // = firstSeatRow + 9
  };
}

/** Najdi sloupec s datem pro daný slot — jdi vlevo, dokud nenarazíš na vyplněnou buňku v date row. */
function findDateCol_(sheet, slotCol, dateRowNum) {
  for (let c = slotCol; c >= 1; c--) {
    const v = sheet.getRange(dateRowNum, c).getValue();
    if (formatDate_(v)) return c;
  }
  return 1;
}

function formatDate_(v) {
  if (v === '' || v == null) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    const d = v;
    return d.getDate() + '.' + (d.getMonth() + 1) + '.' + d.getFullYear();
  }
  return String(v).trim();
}

function formatTime_(v) {
  if (v === '' || v == null) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    const d = v;
    const hh = d.getHours();
    const mm = d.getMinutes();
    return hh + ':' + (mm < 10 ? '0' + mm : mm);
  }
  return String(v).trim();
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* Spusť v editoru ručně (Run ▶ s touto funkcí vybranou v dropdownu)
 * aby Apps Script vyzval o povolení scope `script.external_request`.
 * Po odsouhlasení smaž / nech, je to no-op. */
function authorizeExternalFetch() {
  const r = UrlFetchApp.fetch('https://example.com', { muteHttpExceptions: true });
  console.log('HTTP', r.getResponseCode());
}

/* ───────── Resend email ───────── */

function sendConfirmationEmail_(r) {
  const debug = { from: FROM_EMAIL, to: r.to };
  const key = PropertiesService.getScriptProperties().getProperty('RESEND_API_KEY');
  if (!key) {
    debug.status = 'skipped';
    debug.reason = 'RESEND_API_KEY property není nastaven v Apps Script (Project Settings → Script properties).';
    console.warn(debug.reason);
    return debug;
  }
  debug.keyPrefix = key.substring(0, 7) + '…';
  try {
    const payload = {
      from: FROM_EMAIL,
      to: [r.to],
      subject: EMAIL_SUBJECT,
      html: buildEmailHtml_(r),
      text: buildEmailText_(r),
    };
    const t0 = Date.now();
    const res = UrlFetchApp.fetch('https://api.resend.com/emails', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    debug.httpCode = res.getResponseCode();
    debug.elapsedMs = Date.now() - t0;
    const body = res.getContentText();
    debug.bodyPreview = body.length > 800 ? body.substring(0, 800) + '…' : body;
    if (debug.httpCode >= 200 && debug.httpCode < 300) {
      debug.status = 'sent';
      try { debug.resendId = JSON.parse(body).id; } catch (e) {}
    } else {
      debug.status = 'failed:' + debug.httpCode;
      console.warn('Resend ' + debug.httpCode + ': ' + body);
    }
    return debug;
  } catch (err) {
    debug.status = 'error';
    debug.error = String(err && err.message || err);
    console.warn('Resend výjimka: ' + debug.error);
    return debug;
  }
}

function buildEmailText_(r) {
  return 'Vaše rezervace na Myšák terase je potvrzena.\n\n'
    + 'Datum: ' + r.date + '\n'
    + 'Čas: ' + r.time + '\n'
    + 'Příjmení: ' + r.surname + '\n'
    + 'Počet míst: ' + r.count + '\n\n'
    + 'Děkujeme a těšíme se na vás.\n'
    + SITE_URL;
}

function buildEmailHtml_(r) {
  const row = (k, v) =>
    '<tr><td style="padding:6px 16px 6px 0;color:#6b4a2c;text-transform:uppercase;letter-spacing:0.06em;font-size:11px;">'
    + k + '</td><td style="padding:6px 0;color:#442a11;font-weight:bold;">' + escapeHtml_(v) + '</td></tr>';
  return ''
    + '<!doctype html><html lang="cs"><head><meta charset="utf-8"></head>'
    + '<body style="margin:0;padding:0;background:#fbfaf6;font-family:Helvetica,Arial,sans-serif;color:#442a11;">'
    + '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fbfaf6;padding:32px 16px;">'
    + '<tr><td align="center">'
    + '<table role="presentation" width="520" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border-top:3px solid #A79961;">'
    + '<tr><td style="padding:32px 32px 8px;text-align:center;">'
    + '<img src="' + SITE_URL + '/img/logo.png" alt="Myšák" style="height:56px;display:inline-block;">'
    + '</td></tr>'
    + '<tr><td style="padding:24px 32px 8px;">'
    + '<h1 style="margin:0 0 8px;font-size:22px;text-transform:uppercase;letter-spacing:0.04em;color:#442a11;">Rezervace potvrzena</h1>'
    + '<p style="margin:0 0 24px;color:#6b4a2c;font-size:14px;">Děkujeme. Těšíme se na vás na Myšák terase.</p>'
    + '<table role="presentation" cellspacing="0" cellpadding="0">'
    + row('Datum', r.date)
    + row('Čas', r.time)
    + row('Příjmení', r.surname)
    + row('Počet míst', String(r.count))
    + '</table>'
    + '</td></tr>'
    + '<tr><td style="padding:24px 32px 32px;border-top:1px solid #ece6d3;color:#9c8f76;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;">'
    + 'Myšák · <a href="' + SITE_URL + '" style="color:#A79961;text-decoration:none;">' + SITE_URL.replace(/^https?:\/\//,'') + '</a>'
    + '</td></tr>'
    + '</table>'
    + '</td></tr></table>'
    + '</body></html>';
}

function escapeHtml_(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
