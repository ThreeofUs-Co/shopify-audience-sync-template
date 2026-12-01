// Builds one table per audience in the audiences dataset. Hashed identifiers only.
const { current: c } = require("includes/clients.js");
const { AUDIENCES, HASH_COLUMNS } = require("includes/audiences.js");

const hashCols = HASH_COLUMNS.map((col) => `cu.${col}`).join(",\n  ");

AUDIENCES.forEach((a) => {
  publish(a.table, {
    type: "table",
    schema: c.audiencesDataset,
    tags: ["audiences"],
    description: `${a.description}. Hashed identifiers only.`,
  }).query((ctx) => {
    if (a.key === "value_seed") {
      return `
SELECT
  ${hashCols},
  ROUND(r.monetary_gbp * ${c.margin}, 2) AS value_gbp
FROM ${ctx.ref("customer_rfm")} AS r
JOIN ${ctx.ref("stg_customers")} AS cu USING (customer_id)
WHERE cu.is_customer_audience_eligible`;
    }
    if (a.rfmSegment) {
      return `
SELECT
  ${hashCols}
FROM ${ctx.ref("customer_rfm")} AS r
JOIN ${ctx.ref("stg_customers")} AS cu USING (customer_id)
WHERE r.segment = '${a.rfmSegment}'
  AND cu.is_customer_audience_eligible`;
    }
    if (a.allBuyers) {
      return `
SELECT
  ${hashCols}
FROM ${ctx.ref("stg_customers")} AS cu
WHERE cu.has_match_key
  AND EXISTS (
    SELECT 1 FROM ${ctx.ref("stg_orders")} AS o
    WHERE o.customer_id = cu.customer_id AND o.is_purchase
  )`;
    }
    if (a.key === "q4_shoppers") {
      const q = c.q4Shoppers;
      const pad = (n) => String(n).padStart(2, "0");
      if (q.windowStart.month * 100 + q.windowStart.day > q.windowEnd.month * 100 + q.windowEnd.day) {
        throw new Error("q4Shoppers: windowStart must be before windowEnd in the same calendar year.");
      }
      const today = `CURRENT_DATE('${c.timezone}')`;
      return `
-- Season = ${pad(q.windowStart.day)}/${pad(q.windowStart.month)} to ${pad(q.windowEnd.day)}/${pad(q.windowEnd.month)}.
-- The ${q.finishedSeasons} most recent finished seasons${q.includeSeasonInProgress ? ", plus the current one while in progress" : ""}.
WITH seasons AS (
  SELECT DATE(y, ${q.windowStart.month}, ${q.windowStart.day}) AS window_start,
         DATE(y, ${q.windowEnd.month}, ${q.windowEnd.day}) AS window_end
  FROM UNNEST(GENERATE_ARRAY(EXTRACT(YEAR FROM ${today}) - ${q.finishedSeasons} - 1, EXTRACT(YEAR FROM ${today}))) AS y
),
windows AS (
  (SELECT * FROM seasons WHERE window_end < ${today}
   QUALIFY ROW_NUMBER() OVER (ORDER BY window_start DESC) <= ${q.finishedSeasons})
  ${q.includeSeasonInProgress ? `UNION ALL
  SELECT * FROM seasons WHERE ${today} BETWEEN window_start AND window_end` : ""}
)
SELECT
  ${hashCols}
FROM ${ctx.ref("stg_customers")} AS cu
WHERE cu.is_customer_audience_eligible
  AND EXISTS (
    SELECT 1
    FROM ${ctx.ref("stg_orders")} AS o
    JOIN windows AS w ON o.order_date BETWEEN w.window_start AND w.window_end
    WHERE o.customer_id = cu.customer_id AND o.is_purchase
  )`;
    }
    // subscribers_never_purchased: subscribed, has an identifier, no valid order ever.
    return `
SELECT
  ${hashCols}
FROM ${ctx.ref("stg_customers")} AS cu
WHERE cu.is_subscriber
  AND cu.has_match_key
  AND NOT EXISTS (
    SELECT 1 FROM ${ctx.ref("stg_orders")} AS o
    WHERE o.customer_id = cu.customer_id AND o.is_valid_order
  )`;
  });
});
