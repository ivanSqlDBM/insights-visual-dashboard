/**
 * Insights Dashboard automation.
 * Bound to the Insights spreadsheet. Receives weekly data pushes from the
 * Claude routine (doPost) and updates the Data tab + Dashboard + per-role tabs.
 *
 * Write model (important): the Data sheet and every role tab are APPEND-ONLY and
 * keyed by Message TS. Each run the automation overwrites only its own columns
 * (matched by header NAME, not position) on the matching row, appends genuinely
 * new insights at the bottom, and NEVER deletes rows. That keeps Manual Notes and
 * any column a user adds to the right glued to the same insight across runs, and
 * lets Status flip Open -> Complete in place when an insight is acknowledged.
 *
 * One-time setup (in this order):
 *   1. Edit setSecret() below, paste a random secret, run it once, then
 *      restore the placeholder text so the secret isn't left in the code.
 *   2. Run setup() once to create the Data + Dashboard tabs.
 *   3. Deploy > New deployment > Web app, "Execute as: Me",
 *      "Who has access: Anyone". Copy the web app URL.
 */

var DATA_SHEET = 'Data';
var DASH_SHEET = 'Dashboard';
var OWNER_TAB_PREFIX = '👤 '; // legacy per-person tabs (removed by setup())
var SECRET_PROP = 'WEBAPP_SECRET';
var CHANNEL_ID = 'C0ATY3Y6Q9E'; // #insights_calls — used to build Slack permalinks

// Initial data-extraction boundary, surfaced on the Dashboard so the team knows how
// far back the data goes. Mirrors `oldest=1778191200` in routine-prompt.md (a fixed
// Unix instant). Edit here if the boundary ever changes.
var EXTRACTION_START = '2026-05-08';

// Product role split by Slack user ID (mirrors routine-prompt.md). The routine
// already sends the resolved sub-role; this is a defensive single source.
var PRODUCT_ROLE_BY_ID = {
  'U01NU9F0Q8H': 'Product',             // Serge
  'U039G4HPRC7': 'Product Integration', // Artem
  'U9Q4TRDM1': 'Product AI'             // Ed
};

var DATA_HEADERS = [
  'Message TS', 'Date', 'Owner', 'Owner User ID', 'Role', 'Category',
  'Account', 'Insight Summary', 'Call Link', 'Status', 'Auto Notes',
  'Manual Notes'
];

// Columns the automation owns on the Data sheet (everything except the
// user-owned Manual Notes). These are written/overwritten every run.
var DATA_AUTOMATION_HEADERS = DATA_HEADERS.filter(function (h) {
  return h !== 'Manual Notes';
});

// Per-role tab layout. 'Message TS' is column A and hidden — it is the upsert
// key. 'Owner' is the first visible column (a role can have multiple owners).
// All of these are automation-owned; users add their own columns to the right.
var ROLE_TAB_HEADERS = [
  'Message TS', 'Owner', 'Date', 'Category', 'Account',
  'Insight Summary', 'Slack Link', 'Call Link', 'Status', 'Auto Notes'
];

var KEY_HEADER = 'Message TS';

// Dashboard fixed layout
var FLAGS_HEADER_ROW = 6;
var FLAGS_FIRST_ROW = 7;
var FLAGS_MAX = 10; // rows 7..16 reserved for flag bullets
var TABLES_START_ROW = 18;

function setSecret() {
  var SECRET = 'PASTE_YOUR_SECRET_HERE';
  if (SECRET === 'PASTE_YOUR_SECRET_HERE') {
    throw new Error('Edit setSecret() and paste your real secret first.');
  }
  PropertiesService.getScriptProperties().setProperty(SECRET_PROP, SECRET);
}

function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // --- Data tab (headers only; rows are append-only and never wiped) ---
  var data = ss.getSheetByName(DATA_SHEET) || ss.insertSheet(DATA_SHEET);
  if (data.getLastRow() < 1) {
    data.getRange(1, 1, 1, DATA_HEADERS.length)
      .setValues([DATA_HEADERS])
      .setFontWeight('bold')
      .setBackground('#1c4587')
      .setFontColor('#ffffff');
    data.setFrozenRows(1);
  }

  // --- Dashboard tab ---
  var dash = ss.getSheetByName(DASH_SHEET) || ss.insertSheet(DASH_SHEET, 0);
  dash.clear();

  var kpiHeaders = ['TOTAL INSIGHTS', 'COMPLETE', 'OPEN', 'ACK RATE', 'ACCOUNTS', 'OWNERS', 'CALLS'];
  dash.getRange(1, 1, 1, kpiHeaders.length).setValues([kpiHeaders])
    .setFontWeight('bold')
    .setBackground('#1c4587')
    .setFontColor('#ffffff')
    .setHorizontalAlignment('center');
  dash.getRange(2, 1, 1, 6).setFormulas([[
    '=COUNTA(Data!A2:A)',
    '=COUNTIF(Data!J2:J,"Complete")',
    '=COUNTIF(Data!J2:J,"Open")',
    '=IF(A2=0,0,B2/A2)',
    '=IFERROR(COUNTA(UNIQUE(FILTER(Data!G2:G,Data!G2:G<>""))),0)',
    '=IFERROR(COUNTA(UNIQUE(FILTER(Data!C2:C,Data!C2:C<>""))),0)'
  ]]).setHorizontalAlignment('center').setFontSize(14).setFontWeight('bold');
  dash.getRange(2, 4).setNumberFormat('0.0%');
  // CALLS (col 7) is a computed value written by rebuildDashboard_, not a formula.
  dash.getRange(2, 7).setValue(0)
    .setHorizontalAlignment('center').setFontSize(14).setFontWeight('bold');

  dash.getRange(4, 1).setValue('Last updated').setFontWeight('bold');
  dash.getRange(4, 2).setValue('(never — run the routine)');

  dash.getRange(5, 1).setValue('Data collected since').setFontWeight('bold');
  dash.getRange(5, 2).setValue(EXTRACTION_START);

  dash.getRange(FLAGS_HEADER_ROW, 1).setValue('🚩 Worth flagging this week')
    .setFontWeight('bold').setBackground('#fce5cd');

  dash.setColumnWidth(1, 220);

  cleanupLegacyOwnerTabs_(ss);
  SpreadsheetApp.flush();
}

function doPost(e) {
  var out;
  try {
    var body = JSON.parse(e.postData.contents);
    var stored = PropertiesService.getScriptProperties().getProperty(SECRET_PROP);
    if (!stored || body.secret !== stored) {
      return jsonOut_({ ok: false, error: 'invalid secret' });
    }
    var rows = body.rows || [];   // arrays of 11 values (no Manual Notes)
    var flags = body.flags || []; // array of strings

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var data = ss.getSheetByName(DATA_SHEET);
    if (!data) throw new Error('Data sheet missing — run setup() first.');

    // Upsert the Data sheet (append-only, keyed by Message TS). Manual Notes and
    // any user-added columns are left untouched because we only write automation
    // columns, located by header name.
    var dataRecords = rows.map(function (r) {
      return {
        'Message TS': String(r[0]),
        'Date': r[1],
        'Owner': r[2],
        'Owner User ID': r[3],
        'Role': r[4],
        'Category': r[5],
        'Account': r[6],
        'Insight Summary': r[7],
        'Call Link': r[8],
        'Status': r[9],
        'Auto Notes': r[10]
      };
    });
    var stats = upsertSheet_(data, dataRecords, DATA_HEADERS, DATA_AUTOMATION_HEADERS);

    // Rebuild dashboard + role tabs from the full Data sheet (canonical order),
    // so they reflect every retained row, not just this run's payload.
    var allRows = readDataRows_(data);
    rebuildDashboard_(ss, allRows, flags, body.run_timestamp);
    ensureRoleTabs_(ss, allRows);

    out = {
      ok: true, rows: allRows.length, url: ss.getUrl(),
      updated: stats.updated, appended: stats.appended, flags: flags.length
    };
  } catch (err) {
    out = { ok: false, error: String(err) };
  }
  return jsonOut_(out);
}

/**
 * Append-only, header-name-keyed upsert.
 * - records: array of {headerName: value} objects (only automation columns).
 * - canonicalHeaders: headers to write if the sheet has no header row yet.
 * - automationHeaders: the columns this run owns and overwrites.
 * Existing rows (matched on KEY_HEADER) have only their automation cells
 * rewritten; new rows are appended; nothing is ever deleted.
 */
function upsertSheet_(sheet, records, canonicalHeaders, automationHeaders) {
  ensureHeaders_(sheet, canonicalHeaders);

  // Map header name -> 1-based column index from the live header row.
  var lastCol = sheet.getLastColumn();
  var headerRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var colOf = {};
  headerRow.forEach(function (h, i) {
    if (h !== '' && h !== null && colOf[h] === undefined) colOf[h] = i + 1;
  });

  // Ensure every automation header has a column (append missing ones at the end).
  automationHeaders.forEach(function (h) {
    if (colOf[h] === undefined) {
      lastCol += 1;
      sheet.getRange(1, lastCol).setValue(h)
        .setFontWeight('bold').setBackground('#1c4587').setFontColor('#ffffff');
      colOf[h] = lastCol;
    }
  });

  var keyCol = colOf[KEY_HEADER];

  // Build Message TS -> existing row number.
  var index = {};
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var keys = sheet.getRange(2, keyCol, lastRow - 1, 1).getValues();
    keys.forEach(function (r, i) {
      var k = String(r[0]);
      if (k) index[k] = i + 2;
    });
  }

  // Partition into updates vs appends; assign rows for appends.
  var nextRow = lastRow + 1;
  var appended = 0;
  var plan = records.map(function (rec) {
    var ts = String(rec[KEY_HEADER]);
    var row = index[ts];
    if (!row) { row = nextRow++; index[ts] = row; appended++; }
    return { row: row, rec: rec };
  });

  // Grow the grid if we need more rows than currently exist.
  var needed = nextRow - 1;
  if (needed > sheet.getMaxRows()) {
    sheet.insertRowsAfter(sheet.getMaxRows(), needed - sheet.getMaxRows());
  }

  // Keep the key column as text so "1781041523.787929" is never coerced to a float.
  if (needed > 1) sheet.getRange(2, keyCol, needed - 1, 1).setNumberFormat('@');

  // Write only the automation cells of each planned row.
  plan.forEach(function (p) {
    var colToValue = {};
    automationHeaders.forEach(function (h) {
      colToValue[colOf[h]] = (p.rec[h] === undefined ? '' : p.rec[h]);
    });
    setRowCells_(sheet, p.row, colToValue);
  });

  return { updated: plan.length - appended, appended: appended };
}

// Writes only the given cells {colIndex: value} on a row, batching contiguous
// runs into single setValues calls. Never touches columns outside colToValue,
// so user-added columns are preserved. Strings beginning with "=" become formulas.
function setRowCells_(sheet, row, colToValue) {
  var cols = Object.keys(colToValue).map(Number).sort(function (a, b) { return a - b; });
  var i = 0;
  while (i < cols.length) {
    var j = i;
    while (j + 1 < cols.length && cols[j + 1] === cols[j] + 1) j++;
    var run = [];
    for (var c = cols[i]; c <= cols[j]; c++) run.push(colToValue[c]);
    sheet.getRange(row, cols[i], 1, run.length).setValues([run]);
    i = j + 1;
  }
}

function ensureHeaders_(sheet, headers) {
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  var hasHeader = lastRow >= 1 && lastCol >= 1 &&
    sheet.getRange(1, 1, 1, lastCol).getValues()[0].some(function (v) {
      return v !== '' && v !== null;
    });
  if (!hasHeader) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setBackground('#1c4587').setFontColor('#ffffff');
    sheet.setFrozenRows(1);
  }
}

// Reads the Data sheet into rows ordered by canonical DATA_HEADERS, regardless of
// the physical column layout (so user-inserted columns don't shift indices).
function readDataRows_(sheet) {
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2) return [];
  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var header = values[0];
  var colOf = {};
  header.forEach(function (h, i) { if (h !== '' && colOf[h] === undefined) colOf[h] = i; });
  return values.slice(1).map(function (row) {
    return DATA_HEADERS.map(function (h) {
      var i = colOf[h];
      return i === undefined ? '' : row[i];
    });
  });
}

function rebuildDashboard_(ss, rows, flags, runTimestamp) {
  var dash = ss.getSheetByName(DASH_SHEET);
  if (!dash) throw new Error('Dashboard sheet missing — run setup() first.');

  dash.getRange(4, 2).setValue(runTimestamp || new Date().toISOString());

  // Re-assert the extraction-start label each run so live deployments pick it up
  // without re-running setup().
  dash.getRange(5, 1).setValue('Data collected since').setFontWeight('bold');
  dash.getRange(5, 2).setValue(EXTRACTION_START);

  // CALLS = distinct Gong calls (dedupe by the id= param of the Call Link).
  var calls = {};
  rows.forEach(function (r) {
    var link = String(r[8] || '');
    var m = link.match(/[?&]id=([^&]+)/);
    var id = m ? m[1] : '';
    if (id) calls[id] = true;
  });
  dash.getRange(2, 7).setValue(Object.keys(calls).length);

  // Flags
  dash.getRange(FLAGS_FIRST_ROW, 1, FLAGS_MAX, 6).clearContent();
  var bullets = flags.slice(0, FLAGS_MAX).map(function (f) {
    return [(f.indexOf('•') === 0 ? f : '• ' + f)];
  });
  if (bullets.length) {
    dash.getRange(FLAGS_FIRST_ROW, 1, bullets.length, 1).setValues(bullets).setWrap(true);
  }

  // Clear everything below the flags region, then write owner + category tables
  var maxRows = dash.getMaxRows();
  if (maxRows >= TABLES_START_ROW) {
    dash.getRange(TABLES_START_ROW, 1, maxRows - TABLES_START_ROW + 1, 8).clear();
  }

  var ownerTable = aggregate_(rows, function (r) { return r[2]; }, function (r) { return r[4]; });
  var catTable = aggregate_(rows, function (r) { return r[5]; }, null);

  var row = TABLES_START_ROW;
  row = writeTable_(dash, row, 'By owner',
    ['Owner', 'Role', 'Open', 'Complete', 'Total', 'Ack rate'], ownerTable);
  row += 1;
  writeTable_(dash, row, 'By category',
    ['Category', '', 'Open', 'Complete', 'Total', 'Ack rate'], catTable);
}

function aggregate_(rows, keyFn, subFn) {
  var map = {};
  rows.forEach(function (r) {
    var k = keyFn(r);
    if (!k) return;
    if (!map[k]) map[k] = { sub: subFn ? subFn(r) : '', open: 0, complete: 0 };
    if (String(r[9]) === 'Complete') map[k].complete++; else map[k].open++;
  });
  return Object.keys(map).map(function (k) {
    var v = map[k];
    var total = v.open + v.complete;
    return [k, v.sub, v.open, v.complete, total, total ? v.complete / total : 0];
  }).sort(function (a, b) { return b[2] - a[2] || b[4] - a[4]; });
}

function writeTable_(sheet, startRow, title, headers, tableRows) {
  sheet.getRange(startRow, 1).setValue(title).setFontWeight('bold');
  sheet.getRange(startRow + 1, 1, 1, headers.length).setValues([headers])
    .setFontWeight('bold').setBackground('#d9e2f3');
  if (tableRows.length) {
    sheet.getRange(startRow + 2, 1, tableRows.length, headers.length).setValues(tableRows);
    sheet.getRange(startRow + 2, headers.length, tableRows.length, 1).setNumberFormat('0.0%');
  }
  return startRow + 2 + tableRows.length + 1;
}

// One materialized, append-only tab per role. Each tab carries an Owner column
// (a role can have multiple owners), a clickable Slack link, and ALL statuses —
// the Status cell flips Open -> Complete in place on acknowledgment.
function ensureRoleTabs_(ss, rows) {
  var byRole = {};
  rows.forEach(function (r) {
    var role = String(r[4] || '').trim() || 'Unassigned';
    (byRole[role] = byRole[role] || []).push(r);
  });

  Object.keys(byRole).forEach(function (role) {
    var name = (role || 'Unassigned').substring(0, 99);
    var sheet = ss.getSheetByName(name) || ss.insertSheet(name);

    var records = byRole[role].map(function (r) {
      var ts = String(r[0]);
      return {
        'Message TS': ts,
        'Owner': r[2],
        'Date': r[1],
        'Category': r[5],
        'Account': r[6],
        'Insight Summary': r[7],
        'Slack Link': slackLink_(ts),
        'Call Link': r[8],
        'Status': r[9],
        'Auto Notes': r[10]
      };
    });
    upsertSheet_(sheet, records, ROLE_TAB_HEADERS, ROLE_TAB_HEADERS);

    // Presentation (idempotent each run; never touches data rows).
    sheet.hideColumns(1); // Message TS (upsert key)
    if (sheet.getLastRow() > 1) {
      // Sort newest-first by Date. Sort the full width so the hidden Message TS key
      // (col A) and any user-added columns move with their row — append-only invariant
      // is preserved (rows reordered, never added/deleted).
      sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn())
        .sort({ column: 3, ascending: false }); // Date desc
      sheet.getRange(2, 3, sheet.getLastRow() - 1, 1).setNumberFormat('yyyy-mm-dd'); // Date
    }
    sheet.setColumnWidth(6, 420); // Insight Summary
  });
}

// Slack permalink as a clickable HYPERLINK formula, derived from Message TS.
function slackLink_(ts) {
  var url = 'https://slack.com/archives/' + CHANNEL_ID + '/p' + String(ts).replace('.', '');
  return '=HYPERLINK("' + url + '","open")';
}

// Remove legacy per-person tabs (they were read-only FILTER views with no user
// data, so deletion is safe). Replaced by per-role tabs.
function cleanupLegacyOwnerTabs_(ss) {
  ss.getSheets().forEach(function (sh) {
    if (sh.getName().indexOf(OWNER_TAB_PREFIX) === 0) ss.deleteSheet(sh);
  });
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
