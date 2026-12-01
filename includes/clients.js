// =====================================================================
// CLIENT SETTINGS
// Everything client-specific lives here. Models never hard-code these.
// Adding a client = copy the `demo` block, change the values, and give the
// client its own release configuration in Google Cloud (vars.client = <key>).
// =====================================================================

const CLIENTS = {
  demo: {
    name: "Demo Store",
    bronzeDataset: "demo_bronze",
    stagingDataset: "demo_staging", // cleaned data. Still contains readable personal data.
    audiencesDataset: "demo_audiences", // outputs. Hashed identifiers only.
    timezone: "Europe/London",
    defaultCountry: "GB", // used when a phone number has no country code
    margin: 0.5, // value seed value = net revenue x margin. Use your real gross margin.

    // The run fails (and skips all models) unless the Shopify tables were loaded
    // today (in `timezone`). Protects against building audiences from yesterday's data.
    freshness: { requireLoadedToday: true },

    // ---------------------------------------------------------------
    // CONSENT (uses Shopify emailMarketingConsent.marketingState)
    // A blank state is treated as "NO_STATE".
    // ---------------------------------------------------------------
    consent: {
      // Removed from the customer audiences (value seed + the four RFM audiences).
      // To tighten later, e.g. subscribers only: add "NOT_SUBSCRIBED" and "NO_STATE".
      excludedStates: ["UNSUBSCRIBED", "INVALID"],
      // Who counts as a subscriber for "Subscribers, never purchased".
      subscriberStates: ["SUBSCRIBED"],
    },

    // ---------------------------------------------------------------
    // REVENUE
    // net revenue = (total - shipping paid - gift cards - refunds), with tax removed,
    // floored at 0, converted to GBP.
    // ---------------------------------------------------------------
    revenue: {
      pricesIncludeTax: true, // UK Shopify prices include VAT
      // Fallback only. Used while the orders table has no `total_tax_amount`
      // column (or the value is blank). Real tax is used as soon as it appears.
      vatFallbackRates: { GBP: 0.2, AUD: 0.1 },
      // Shopify reports amounts in the shop's currency.
      // Approximate rates are fine for ranking customers. Review a couple of times a year.
      // An order in a currency missing here fails a data check (so nothing is silently wrong).
      fxToGbp: { GBP: 1.0, AUD: 0.5 },
      excludeGiftCards: true,
      giftCardProductTypes: ["Digital Gift Cards"],
    },

    // Orders that don't count at all (not as revenue, not as a purchase).
    orderExclusions: {
      excludeCancelled: true,
      excludedFinancialStatuses: ["VOIDED"],
      excludeZeroValue: true, // order total of exactly 0 (replacements, exchange add-ons)
      excludedSourceNames: ["shopify_draft_order"],
      // Case-insensitive patterns matched against each order tag.
      excludedTagPatterns: ["^pr gift$", "^replacement$", "^wholesale order$"],
    },

    // ---------------------------------------------------------------
    // RFM SEGMENTS. Example values: calibrate them from your own order history
    // with the queries in SETUP.md section 11 once full history is loaded.
    //   Recency  = days since last purchase -> decides active / lapsing / lapsed
    //   Frequency = separate purchase days (same-day orders count once)  } measured over the
    //   Monetary = net revenue (GBP, ex VAT and shipping)                } lookback window
    //                                                                   -> decide "meets the high-value bar"
    // Every eligible buyer lands in exactly one segment:
    //                        meets bar     doesn't meet bar
    //   active  (<= interval x activeMultiplier)   high_value    low_value
    //   lapsing (up to interval x lapsedMultiplier) at_risk      disengaged
    //   lapsed  (beyond that)                       disengaged   disengaged
    // ---------------------------------------------------------------
    rfm: {
      repurchaseIntervalDays: 120, // typical days between two purchases (median)
      activeMultiplier: 3,         // active = bought within 360 days
      lapsedMultiplier: 6,         // lapsed = no purchase for over 720 days
      highValueLookbackMonths: 36, // window the high-value bar is measured over
      highValueMinPurchases: 3,    // 3+ purchase days in the lookback ...
      highValueMinRevenueGbp: 250, // ... or this much net revenue in the lookback
    },

    // ---------------------------------------------------------------
    // Q4 SHOPPERS: eligible customers with at least one purchase (same rules as RFM)
    // between windowStart and windowEnd (inclusive, London date) in:
    //   - the last `finishedSeasons` seasons that have ended, plus
    //   - the current season while it is in progress (if includeSeasonInProgress).
    // e.g. 5 Nov 2026 -> 2023, 2024, 2025 + 2026 so far. 25 Dec 2026 -> 2024, 2025, 2026.
    // Overlaps the RFM audiences on purpose, like the value seed.
    // The window must sit inside one calendar year (start before end).
    // ---------------------------------------------------------------
    q4Shoppers: {
      windowStart: { month: 11, day: 1 },
      windowEnd: { month: 12, day: 24 },
      finishedSeasons: 3,
      includeSeasonInProgress: true,
    },

    // ---------------------------------------------------------------
    // IDENTIFIERS
    // Phone/postcode/country aren't in the bronze table yet. Each is looked up
    // from these possible column paths, first match wins, and blank if none
    // exist, so nothing breaks before or after they're added.
    // ---------------------------------------------------------------
    identifierPaths: {
      phone: ["$.phone", "$.defaultPhoneNumber.phoneNumber", "$.defaultAddress.phone", "$.default_address_phone"],
      postcode: ["$.defaultAddress.zip", "$.default_address_zip", "$.zip", "$.postcode"],
      country: [
        "$.defaultAddress.countryCodeV2",
        "$.defaultAddress.countryCode",
        "$.default_address_country_code",
        "$.countryCode",
        "$.country_code",
      ],
    },
    // Orders: optional real tax column (same idea).
    taxPaths: ["$.total_tax_amount", "$.totalTax", "$.total_tax"],
  },
};

// Country -> phone calling code, for numbers written in local format (e.g. 07...)
const CALLING_CODES = { GB: "44", IE: "353", AU: "61", NZ: "64", US: "1", CA: "1", FR: "33", DE: "49", NL: "31" };

const clientKey = dataform.projectConfig.vars.client;
const current = CLIENTS[clientKey];
if (!current) {
  throw new Error(`Unknown client "${clientKey}". Add it to includes/clients.js.`);
}

module.exports = { CLIENTS, current, clientKey, CALLING_CODES };
