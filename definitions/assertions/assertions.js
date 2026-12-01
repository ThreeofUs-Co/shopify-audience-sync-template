// Data quality checks. Each query returns the rows that break a rule:
// zero rows = pass, any rows = the run is marked failed.
const { current: c, clientKey } = require("includes/clients.js");
const { AUDIENCES, HASH_COLUMNS } = require("includes/audiences.js");
const s = require("includes/sql.js");

const opts = (extra = {}) => ({ schema: c.stagingDataset, tags: ["audiences"], ...extra });
const rfmAudiences = AUDIENCES.filter((a) => a.rfmSegment);

// Every check is registered here so `checks_passed` (bottom of file) can depend on all of them.
const checkNames = [];
const check = (name, options) => {
  checkNames.push(name);
  return assert(name, options);
};

// 1. Shopify data must be from today. Every model depends on this, so if the morning
//    Shopify load hasn't landed, nothing is rebuilt (yesterday's audiences stay as they are)
//    and the run is marked failed, which triggers the alert email.
check("assert_bronze_is_fresh", opts({ description: `Bronze tables loaded today (${c.timezone})` })).query(
  (ctx) =>
    ["shopify_Customers", "shopify_Orders"]
      .map(
        (t) => `
SELECT '${t}' AS table_name, MAX(connectorRunTime) AS last_loaded
FROM ${ctx.ref(c.bronzeDataset, t)}
HAVING MAX(connectorRunTime) IS NULL
    ${c.freshness.requireLoadedToday ? `OR DATE(MAX(connectorRunTime), '${c.timezone}') < CURRENT_DATE('${c.timezone}')` : ""}`
      )
      .join("\nUNION ALL")
);

// 2. Staging keys are unique.
[
  ["stg_customers", "customer_id"],
  ["stg_orders", "order_id"],
  ["customer_rfm", "customer_id"],
].forEach(([table, key]) =>
  check(`assert_${table}_unique`, opts()).query(
    (ctx) => `SELECT ${key}, COUNT(*) AS n FROM ${ctx.ref(table)} GROUP BY ${key} HAVING n > 1`
  )
);

// 3. Every valid order has a revenue figure (fails if a new currency has no exchange/VAT rate).
check("assert_orders_revenue_complete", opts()).query(
  (ctx) => `
SELECT order_id, currency, fx_to_gbp, tax_amount
FROM ${ctx.ref("stg_orders")}
WHERE is_valid_order AND (net_revenue_gbp IS NULL OR fx_to_gbp IS NULL OR tax_amount IS NULL)`
);

// 4. No customer appears in more than one RFM audience.
check("assert_rfm_audiences_exclusive", opts()).query(
  (ctx) => `
SELECT customer_key, ARRAY_AGG(audience) AS audiences
FROM (
  ${rfmAudiences.map((a) => `SELECT customer_key, '${a.key}' AS audience FROM ${ctx.ref(a.table)}`).join("\n  UNION ALL ")}
)
GROUP BY customer_key
HAVING COUNT(*) > 1`
);

// 4b. Every eligible buyer is in exactly one RFM audience, and nobody else is in them.
check("assert_rfm_audiences_exhaustive", opts()).query(
  (ctx) => `
WITH eligible_buyers AS (
  SELECT cu.customer_key
  FROM ${ctx.ref("customer_rfm")} AS r
  JOIN ${ctx.ref("stg_customers")} AS cu USING (customer_id)
  WHERE cu.is_customer_audience_eligible
),
members AS (
  SELECT customer_key, COUNT(*) AS n_audiences
  FROM (
    ${rfmAudiences.map((a) => `SELECT customer_key FROM ${ctx.ref(a.table)}`).join("\n    UNION ALL ")}
  )
  GROUP BY customer_key
)
SELECT
  COALESCE(e.customer_key, m.customer_key) AS customer_key,
  e.customer_key IS NOT NULL AS is_eligible_buyer,
  COALESCE(m.n_audiences, 0) AS n_audiences
FROM eligible_buyers AS e
FULL OUTER JOIN members AS m USING (customer_key)
WHERE e.customer_key IS NULL OR COALESCE(m.n_audiences, 0) != 1`
);

// 5. Per audience: no duplicate members, every member has an email or phone hash,
//    and every identifier column is a SHA-256 hash (64 lowercase hex characters).
AUDIENCES.forEach((a) => {
  check(`assert_${a.table}_unique`, opts()).query(
    (ctx) => `SELECT customer_key, COUNT(*) AS n FROM ${ctx.ref(a.table)} GROUP BY customer_key HAVING n > 1`
  );
  check(`assert_${a.table}_has_match_key`, opts()).query(
    (ctx) => `SELECT customer_key FROM ${ctx.ref(a.table)} WHERE email_sha256 IS NULL AND phone_sha256 IS NULL`
  );
  check(`assert_${a.table}_hashed_only`, opts()).query(
    (ctx) => `
SELECT customer_key
FROM ${ctx.ref(a.table)}
WHERE ${HASH_COLUMNS.map((col) => `NOT REGEXP_CONTAINS(IFNULL(${col}, '${"0".repeat(64)}'), r'^[0-9a-f]{64}$')`).join("\n   OR ")}`
  );
});

// 6. The audiences dataset only contains allowed columns (stops a readable email,
//    name or phone column ever being added to an output table by mistake).
const allowedColumns = [
  ...HASH_COLUMNS,
  "value_gbp",
  // audience_summary columns (counts only, no personal data)
  "run_date", "run_at", "client", "row_type", "audience_key", "description", "members",
  "with_email", "with_phone", "with_postcode", "total_value_gbp", "orders_from", "orders_to",
  "tax_is_actual", "settings_json",
  // checks_passed
  "checks_count",
];
check("assert_audiences_allowed_columns_only", opts({ dependencies: [...AUDIENCES.map((a) => a.table), "audience_summary"] })).query(
  (ctx) => `
SELECT table_name, column_name
FROM \`${dataform.projectConfig.defaultDatabase}.${c.audiencesDataset}\`.INFORMATION_SCHEMA.COLUMNS
WHERE column_name NOT IN (${s.list(allowedColumns)})`
);

// 7. Consent is respected: no excluded-consent customer in the customer audiences,
//    and only subscribers in the subscriber audience.
//    all_customers (allBuyers) is not part of this check.
const consentCheckedAudiences = AUDIENCES.filter((a) => !a.allBuyers);
check("assert_audiences_respect_consent", opts()).query(
  (ctx) => `
SELECT a.audience, a.customer_key, cu.marketing_state
FROM (
  ${consentCheckedAudiences.map((a) => `SELECT customer_key, '${a.key}' AS audience FROM ${ctx.ref(a.table)}`).join("\n  UNION ALL ")}
) AS a
JOIN ${ctx.ref("stg_customers")} AS cu USING (customer_key)
WHERE (a.audience != 'subscribers_never_purchased' AND cu.is_consent_excluded)
   OR (a.audience = 'subscribers_never_purchased' AND NOT cu.is_subscriber)`
);

// 8. Value seed values are positive.
check("assert_value_seed_positive", opts()).query(
  (ctx) => `SELECT customer_key, value_gbp FROM ${ctx.ref("aud_value_seed")} WHERE value_gbp IS NULL OR value_gbp <= 0`
);

// 9. Marker for the Meta sync: one row per day, written ONLY when every check above passed
//    in this run (Dataform skips it if any check fails). The sync refuses to upload unless
//    today's row exists and is newer than the audience tables.
publish("checks_passed", {
  type: "incremental",
  schema: c.audiencesDataset,
  tags: ["audiences"],
  uniqueKey: ["run_date"],
  dependencies: checkNames,
  description: "One row per day when every data check passed. Read by the Meta sync. No personal data.",
}).query(
  () => `
SELECT
  CURRENT_DATE('${c.timezone}') AS run_date,
  CURRENT_TIMESTAMP() AS run_at,
  '${clientKey}' AS client,
  ${checkNames.length} AS checks_count`
);
