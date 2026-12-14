'use strict';

/** Replace legacy DCC company defaults with MKG / MKG GREEN ENERGY. */
const id = '021_mkg_company_defaults';

function up(db) {
  const now = new Date().toISOString();
  const upsert = db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );

  upsert.run('companies_list', JSON.stringify(['MKG']), now);

  const site = db.prepare(`SELECT value FROM settings WHERE key = 'SITE_NAME' LIMIT 1`).get();
  if (site?.value && /\bDCC\b/i.test(String(site.value))) {
    upsert.run('SITE_NAME', String(site.value).replace(/\bDCC\b/gi, 'MKG'), now);
  }

  const reportName = db
    .prepare(`SELECT value FROM settings WHERE key = 'REPORT_COMPANY_NAME' LIMIT 1`)
    .get();
  if (!reportName?.value || /DAYA CHARAN/i.test(String(reportName.value))) {
    upsert.run('REPORT_COMPANY_NAME', 'MKG GREEN ENERGY', now);
  }

  db.prepare(
    `UPDATE transactions
     SET company = 'MKG'
     WHERE company IS NULL OR TRIM(company) = '' OR UPPER(TRIM(company)) = 'DCC'`,
  ).run();
}

function down(db) {
  /* irreversible branding update — no-op */
}

module.exports = { id, up, down };
