// Small helpers that turn config into SQL snippets.

const { CALLING_CODES } = require("includes/clients.js");

// 'a','b' list for IN (...). Escapes single quotes.
const list = (values) => values.map((v) => `'${String(v).replace(/'/g, "\\'")}'`).join(", ");

// Read an optional column from a row turned into JSON. First path that has a value wins.
// Missing columns give NULL instead of an error.
const optionalField = (jsonCol, paths) =>
  `COALESCE(${paths.map((p) => `JSON_VALUE(${jsonCol}, '${p}')`).join(", ")}, CAST(NULL AS STRING))`;

// CASE <key> WHEN 'X' THEN <value> ... ELSE NULL
const lookup = (keyExpr, map, quoteValues = false) =>
  `CASE ${keyExpr} ${Object.entries(map)
    .map(([k, v]) => `WHEN '${k}' THEN ${quoteValues ? `'${v}'` : v}`)
    .join(" ")} ELSE NULL END`;

// SHA-256 as lowercase hex (Meta's format). NULL stays NULL.
const sha256 = (expr) => `TO_HEX(SHA256(${expr}))`;

// --- Normalisation to Meta's customer-list spec ---------------------------
// Email: trim + lowercase, must look like an email.
const normEmail = (col) =>
  `IF(REGEXP_CONTAINS(LOWER(TRIM(${col})), r'^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$'), LOWER(TRIM(${col})), NULL)`;

// Names: lowercase, leading titles removed (Mr, Mrs, Miss, Ms, Mx, Dr, Prof),
// letters only (no spaces/punctuation/digits), accents kept as UTF-8.
// Single letters (initials) are dropped as they can't match.
const normName = (col) => `(
    SELECT IF(CHAR_LENGTH(n) >= 2, n, NULL)
    FROM UNNEST([REGEXP_REPLACE(
      REGEXP_REPLACE(LOWER(NORMALIZE(TRIM(${col}), NFC)), r'^(mr|mrs|miss|ms|mx|dr|prof)\\.?\\s+', ''),
      r'[^\\p{L}]', '')]) AS n)`;

// Country: lowercase 2-letter ISO code.
const normCountry = (col) => `IF(REGEXP_CONTAINS(LOWER(TRIM(${col})), r'^[a-z]{2}$'), LOWER(TRIM(${col})), NULL)`;

// Phone: digits only, with country code, no leading + or 00.
// Local-format numbers (leading 0) get the calling code of `countryUpperExpr`.
const normPhone = (rawCol, countryUpperExpr) => {
  const digits = `REGEXP_REPLACE(${rawCol}, r'[^0-9]', '')`;
  const code = lookup(countryUpperExpr, CALLING_CODES, true);
  const withCode = `CASE
      WHEN ${rawCol} IS NULL OR ${digits} = '' THEN NULL
      WHEN STARTS_WITH(TRIM(${rawCol}), '+') THEN ${digits}
      WHEN STARTS_WITH(${digits}, '00') THEN SUBSTR(${digits}, 3)
      WHEN STARTS_WITH(${digits}, '0') THEN CONCAT(${code}, SUBSTR(${digits}, 2))
      ELSE ${digits}
    END`;
  // Valid international numbers are 8-15 digits and never start with 0.
  return `(SELECT IF(REGEXP_CONTAINS(p, r'^[1-9][0-9]{7,14}$'), p, NULL) FROM UNNEST([${withCode}]) AS p)`;
};

// Postcode: lowercase, no spaces/dashes. UK = area+district+sector (drop the last 2
// characters, e.g. "SW1A 1AA" -> "sw1a1"). US = first 5 digits.
const normPostcode = (rawCol, countryLowerExpr) => `(
    SELECT CASE
      WHEN pc IS NULL OR pc = '' THEN NULL
      WHEN ${countryLowerExpr} = 'gb' THEN IF(LENGTH(pc) >= 5, SUBSTR(pc, 1, LENGTH(pc) - 2), NULL)
      WHEN ${countryLowerExpr} = 'us' THEN IF(REGEXP_CONTAINS(pc, r'^[0-9]{5}'), SUBSTR(pc, 1, 5), NULL)
      ELSE pc
    END
    FROM UNNEST([REGEXP_REPLACE(LOWER(${rawCol}), r'[^a-z0-9]', '')]) AS pc)`;

module.exports = { list, optionalField, lookup, sha256, normEmail, normName, normCountry, normPhone, normPostcode };
