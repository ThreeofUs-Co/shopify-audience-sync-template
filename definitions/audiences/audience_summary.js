// One row per audience per day, kept over time so you can watch sizes change.
// Re-running on the same day updates that day's rows instead of adding duplicates.
// Also records a few diagnostic counts (row_type = 'diagnostic') and the settings used.
const { current: c, clientKey } = require("includes/clients.js");
const { AUDIENCES } = require("includes/audiences.js");

const settingsJson = JSON.stringify({ consent: c.consent, revenue: c.revenue, exclusions: c.orderExclusions, rfm: c.rfm, q4Shoppers: c.q4Shoppers, margin: c.margin });

publish("audience_summary", {
  type: "incremental",
  schema: c.audiencesDataset,
  tags: ["audiences"],
  uniqueKey: ["run_date", "audience_key"],
  description: "Audience sizes per run. No personal data.",
}).query((ctx) => {
  const audienceRows = AUDIENCES.map(
    (a) => `
  SELECT
    'audience' AS row_type,
    '${a.key}' AS audience_key,
    '${a.description}' AS description,
    COUNT(*) AS members,
    COUNTIF(email_sha256 IS NOT NULL) AS with_email,
    COUNTIF(phone_sha256 IS NOT NULL) AS with_phone,
    COUNTIF(postcode_sha256 IS NOT NULL) AS with_postcode,
    ${a.key === "value_seed" ? "ROUND(SUM(value_gbp), 2)" : "CAST(NULL AS FLOAT64)"} AS total_value_gbp
  FROM ${ctx.ref(a.table)}`
  ).join("\n  UNION ALL");

  const diag = (key, description, fromWhere) => `
  SELECT 'diagnostic', '${key}', '${description}', COUNT(*), NULL, NULL, NULL, CAST(NULL AS FLOAT64) ${fromWhere}`;

  return `
WITH counts AS (
  ${audienceRows}
  UNION ALL ${diag("diag_customers_total", "All customers in Shopify", `FROM ${ctx.ref("stg_customers")}`)}
  UNION ALL ${diag("diag_excluded_consent", "Customers excluded by consent rule", `FROM ${ctx.ref("stg_customers")} WHERE is_consent_excluded`)}
  UNION ALL ${diag("diag_excluded_no_identifier", "Customers with no valid email or phone", `FROM ${ctx.ref("stg_customers")} WHERE NOT has_match_key`)}
  UNION ALL ${diag("diag_buyers_total", "Customers with at least one purchase", `FROM ${ctx.ref("customer_rfm")}`)}
  UNION ALL ${diag("diag_buyers_eligible", "Buyers eligible for customer audiences (= sum of the four RFM audiences)", `FROM ${ctx.ref("customer_rfm")} JOIN ${ctx.ref("stg_customers")} USING (customer_id) WHERE is_customer_audience_eligible`)}
  UNION ALL ${diag("diag_orders_excluded", "Orders excluded (cancelled, £0, draft, tags...)", `FROM ${ctx.ref("stg_orders")} WHERE NOT is_valid_order`)}
),
order_window AS (
  SELECT MIN(order_date) AS orders_from, MAX(order_date) AS orders_to, LOGICAL_AND(tax_is_actual) AS tax_is_actual
  FROM ${ctx.ref("stg_orders")}
)
SELECT
  CURRENT_DATE('${c.timezone}') AS run_date,
  CURRENT_TIMESTAMP() AS run_at,
  '${clientKey}' AS client,
  counts.*,
  order_window.orders_from,
  order_window.orders_to,
  order_window.tax_is_actual,
  r'''${settingsJson}''' AS settings_json
FROM counts CROSS JOIN order_window`;
});
