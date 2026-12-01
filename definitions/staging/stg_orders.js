// One row per Shopify order with net revenue (GBP, ex tax/shipping/gift cards/refunds)
// and a reason for every excluded order.
const { current: c } = require("includes/clients.js");
const s = require("includes/sql.js");

const ex = c.orderExclusions;
const rev = c.revenue;
const tagRegex = ex.excludedTagPatterns.join("|");

publish("stg_orders", {
  type: "table",
  schema: c.stagingDataset,
  tags: ["audiences"],
  dependencies: ["assert_bronze_is_fresh"],
  description: "Cleaned orders: net revenue in GBP, exclusion reason, purchase flag.",
}).query(
  (ctx) => `
WITH src AS (
  SELECT o.*, TO_JSON(o) AS j
  FROM ${ctx.ref(c.bronzeDataset, "shopify_Orders")} AS o
),

base AS (
  SELECT
    id AS order_id,
    customer_id,
    createdAt AS created_at,
    DATE(createdAt, '${c.timezone}') AS order_date,
    currencyCode AS currency,
    displayFinancialStatus AS financial_status,
    cancelledAt AS cancelled_at,
    sourceName AS source_name,
    tags,
    COALESCE(total_price_amount, 0) AS total_amount,
    COALESCE(subtotal_price_amount, 0) AS subtotal_amount,
    COALESCE(total_refunded_amount, 0) AS refunded_amount,
    SAFE_CAST(${s.optionalField("j", c.taxPaths)} AS NUMERIC) AS tax_amount_actual,
    ${
      rev.excludeGiftCards
        ? `(SELECT COALESCE(SUM(li.discounted_total_amount), 0) FROM UNNEST(lineItems) AS li
            WHERE li.productType IN (${s.list(rev.giftCardProductTypes)}))`
        : "CAST(0 AS NUMERIC)"
    } AS gift_card_amount,
    CAST(${s.lookup("currencyCode", rev.vatFallbackRates)} AS NUMERIC) AS vat_fallback_rate,
    CAST(${s.lookup("currencyCode", rev.fxToGbp)} AS NUMERIC) AS fx_to_gbp
  FROM src
),

tax AS (
  SELECT
    *,
    tax_amount_actual IS NOT NULL AS tax_is_actual,
    -- Real tax if present, otherwise estimate from the VAT rate (prices include VAT).
    COALESCE(tax_amount_actual, ROUND(total_amount * vat_fallback_rate / (1 + vat_fallback_rate), 2)) AS tax_amount
  FROM base
),

money AS (
  SELECT
    *,
    -- Shipping actually paid (after free-shipping discounts).
    GREATEST(total_amount - subtotal_amount ${rev.pricesIncludeTax ? "" : "- tax_amount"}, 0) AS shipping_paid,
    -- Share of each £ that is not tax, also used to take VAT out of refunds.
    IF(total_amount > 0, (total_amount - tax_amount) / total_amount, 1) AS ex_tax_ratio
  FROM tax
),

final AS (
  SELECT
    *,
    ROUND(
      GREATEST((total_amount - shipping_paid - gift_card_amount - refunded_amount) * ex_tax_ratio, 0) * fx_to_gbp,
      2) AS net_revenue_gbp,
    CASE
      WHEN customer_id IS NULL THEN 'no_customer'
      ${ex.excludeCancelled ? "WHEN cancelled_at IS NOT NULL THEN 'cancelled'" : ""}
      ${
        ex.excludedFinancialStatuses.length
          ? `WHEN financial_status IN (${s.list(ex.excludedFinancialStatuses)}) THEN CONCAT('status_', LOWER(financial_status))`
          : ""
      }
      ${ex.excludeZeroValue ? "WHEN total_amount = 0 THEN 'zero_value'" : ""}
      ${
        ex.excludedSourceNames.length
          ? `WHEN source_name IN (${s.list(ex.excludedSourceNames)}) THEN CONCAT('source_', source_name)`
          : ""
      }
      ${
        tagRegex
          ? `WHEN EXISTS (SELECT 1 FROM UNNEST(tags) AS t WHERE REGEXP_CONTAINS(LOWER(t), r'${tagRegex}')) THEN 'excluded_tag'`
          : ""
      }
      ELSE NULL
    END AS exclusion_reason
  FROM money
)

SELECT
  order_id, customer_id, created_at, order_date, currency, financial_status, cancelled_at, source_name, tags,
  total_amount, subtotal_amount, shipping_paid, gift_card_amount, refunded_amount,
  tax_amount, tax_is_actual, fx_to_gbp, net_revenue_gbp,
  exclusion_reason,
  exclusion_reason IS NULL AS is_valid_order,                          -- a real order
  exclusion_reason IS NULL AND net_revenue_gbp > 0 AS is_purchase      -- counts for RFM/value
FROM final
`
);
