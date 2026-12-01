// One row per Shopify customer: identifiers normalised to Meta's spec and hashed,
// plus consent and eligibility flags. Contains readable personal data (staging only).
const { current: c, clientKey } = require("includes/clients.js");
const s = require("includes/sql.js");

publish("stg_customers", {
  type: "table",
  schema: c.stagingDataset,
  tags: ["audiences"],
  dependencies: ["assert_bronze_is_fresh"],
  description: "Cleaned customers with normalised + SHA-256 hashed identifiers and consent flags.",
}).query(
  (ctx) => `
WITH src AS (
  SELECT cu.*, TO_JSON(cu) AS j
  FROM ${ctx.ref(c.bronzeDataset, "shopify_Customers")} AS cu
),

raw AS (
  SELECT
    id AS customer_id,
    createdAt AS created_at,
    email AS email_raw,
    firstName AS first_name_raw,
    lastName AS last_name_raw,
    ${s.optionalField("j", c.identifierPaths.phone)} AS phone_raw,
    ${s.optionalField("j", c.identifierPaths.postcode)} AS postcode_raw,
    ${s.optionalField("j", c.identifierPaths.country)} AS country_raw,
    COALESCE(emailMarketingConsent.marketingState, 'NO_STATE') AS marketing_state,
    emailMarketingConsent.marketingOptInLevel AS marketing_opt_in_level,
    emailMarketingConsent.consentUpdatedAt AS consent_updated_at
  FROM src
),

norm AS (
  SELECT
    *,
    ${s.normEmail("email_raw")} AS email_norm,
    ${s.normName("first_name_raw")} AS first_name_norm,
    ${s.normName("last_name_raw")} AS last_name_norm,
    ${s.normCountry("country_raw")} AS country_norm
  FROM raw
),

norm2 AS (
  SELECT
    *,
    ${s.normPhone("phone_raw", `COALESCE(UPPER(country_norm), '${c.defaultCountry}')`)} AS phone_norm,
    ${s.normPostcode("postcode_raw", `COALESCE(country_norm, LOWER('${c.defaultCountry}'))`)} AS postcode_norm
  FROM norm
)

SELECT
  customer_id,
  ${s.sha256(`CONCAT('${clientKey}:', customer_id)`)} AS customer_key,
  created_at,
  marketing_state,
  marketing_opt_in_level,
  consent_updated_at,

  email_norm, phone_norm, first_name_norm, last_name_norm, postcode_norm, country_norm,

  ${s.sha256("email_norm")} AS email_sha256,
  ${s.sha256("phone_norm")} AS phone_sha256,
  ${s.sha256("first_name_norm")} AS first_name_sha256,
  ${s.sha256("last_name_norm")} AS last_name_sha256,
  ${s.sha256("postcode_norm")} AS postcode_sha256,
  ${s.sha256("country_norm")} AS country_sha256,

  (email_norm IS NOT NULL OR phone_norm IS NOT NULL) AS has_match_key,
  marketing_state IN (${s.list(c.consent.excludedStates)}) AS is_consent_excluded,
  marketing_state IN (${s.list(c.consent.subscriberStates)}) AS is_subscriber,
  (email_norm IS NOT NULL OR phone_norm IS NOT NULL)
    AND marketing_state NOT IN (${s.list(c.consent.excludedStates)}) AS is_customer_audience_eligible
FROM norm2
`
);
