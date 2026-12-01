// One row per customer with at least one purchase: recency, frequency, monetary, segment.
// Built purely from order history (stg_orders).
// Segments are mutually exclusive AND exhaustive: every buyer gets exactly one.
const { current: c } = require("includes/clients.js");

const r = c.rfm;
const activeDays = r.repurchaseIntervalDays * r.activeMultiplier;
const lapsedDays = r.repurchaseIntervalDays * r.lapsedMultiplier;

publish("customer_rfm", {
  type: "table",
  schema: c.stagingDataset,
  tags: ["audiences"],
  description:
    `RFM per buyer. Active <= ${activeDays}d, lapsed > ${lapsedDays}d. High-value bar measured over ` +
    `${r.highValueLookbackMonths} months. Settings in includes/clients.js.`,
}).query(
  (ctx) => `
WITH p AS (
  SELECT
    customer_id,
    order_date,
    net_revenue_gbp,
    order_date > DATE_SUB(CURRENT_DATE('${c.timezone}'), INTERVAL ${r.highValueLookbackMonths} MONTH) AS in_lookback
  FROM ${ctx.ref("stg_orders")}
  WHERE is_purchase
),

agg AS (
  SELECT
    customer_id,
    MIN(order_date) AS first_purchase_date,
    MAX(order_date) AS last_purchase_date,
    -- lifetime (used for the value seed)
    COUNT(DISTINCT order_date) AS frequency,          -- same-day orders count once
    COUNT(*) AS purchase_orders,
    ROUND(SUM(net_revenue_gbp), 2) AS monetary_gbp,
    -- lookback window (used for the high-value bar)
    COUNT(DISTINCT IF(in_lookback, order_date, NULL)) AS frequency_lookback,
    ROUND(COALESCE(SUM(IF(in_lookback, net_revenue_gbp, 0)), 0), 2) AS monetary_lookback_gbp
  FROM p
  GROUP BY customer_id
),

scored AS (
  SELECT
    *,
    DATE_DIFF(CURRENT_DATE('${c.timezone}'), last_purchase_date, DAY) AS recency_days,
    (frequency_lookback >= ${r.highValueMinPurchases}
      OR monetary_lookback_gbp >= ${r.highValueMinRevenueGbp}) AS meets_high_value_bar
  FROM agg
)

SELECT
  *,
  CASE
    WHEN recency_days <= ${activeDays} THEN IF(meets_high_value_bar, 'high_value', 'low_value')
    WHEN recency_days <= ${lapsedDays} THEN IF(meets_high_value_bar, 'at_risk', 'disengaged')
    ELSE 'disengaged'
  END AS segment
FROM scored
`
);
