// The audiences this project builds. Platform-neutral: the mapping to Meta's
// labels happens in the later sync step.
//   rfmSegment = which customer_rfm segment feeds it. Every eligible buyer is in exactly
//   one of the four RFM audiences.
const AUDIENCES = [
  { key: "value_seed", table: "aud_value_seed", description: "Every eligible buyer, with value = net revenue x margin" },
  { key: "high_value", table: "aud_high_value", rfmSegment: "high_value", description: "Active, meets the high-value bar (champions / loyal)" },
  { key: "low_value", table: "aud_low_value", rfmSegment: "low_value", description: "Active, below the high-value bar" },
  { key: "at_risk", table: "aud_at_risk", rfmSegment: "at_risk", description: "Lapsing, meets the high-value bar" },
  { key: "disengaged", table: "aud_disengaged", rfmSegment: "disengaged", description: "Lapsed, or lapsing below the high-value bar" },
  {
    key: "subscribers_never_purchased",
    table: "aud_subscribers_never_purchased",
    description: "Opted-in customers with no orders",
  },
  // Overlaps the RFM audiences by design (not part of the exclusive/exhaustive checks).
  // Window and number of years: `q4Shoppers` in includes/clients.js.
  {
    key: "q4_shoppers",
    table: "aud_q4_shoppers",
    description: "Eligible buyers with a purchase in the Q4 window in any of the recent years",
  },
  // All buyers with a match key.
  {
    key: "all_customers",
    table: "aud_all_customers",
    allBuyers: true,
    description: "All buyers with a match key",
  },
];

// The only columns allowed in the audience tables (checked by an assertion).
const HASH_COLUMNS = [
  "customer_key",
  "email_sha256",
  "phone_sha256",
  "first_name_sha256",
  "last_name_sha256",
  "postcode_sha256",
  "country_sha256",
];

module.exports = { AUDIENCES, HASH_COLUMNS };
