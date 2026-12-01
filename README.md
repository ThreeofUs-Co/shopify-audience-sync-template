# Shopify audience sync

Builds customer audiences from Shopify data in BigQuery every morning, and syncs them weekly to
Meta Custom Audiences and Google Ads Customer Match. It replaces manual customer list uploads.

This is step 2 of a two-part template. Step 1, which loads Shopify data into BigQuery, is
[shopify-bigquery-ingest-template](https://github.com/ThreeofUs-Co/shopify-bigquery-ingest-template). The full walkthrough
is in our blog post (link to come).

Built by [Three of Us](https://threeofus.co). Shared as is under the MIT licence: use it, change it,
no support promised.

## What it does

- **Dataform** (repo root: `workflow_settings.yaml`, `definitions/`, `includes/`) cleans customers and
  orders, works out net revenue and value, sorts every buyer into one of four RFM segments (high
  value, low value, at risk, disengaged), and builds hashed audience tables. 30+ assertions stop
  the run if anything looks wrong.
- **Meta sync** (`sync/`) replaces each Meta custom audience every Monday, in batches of 10,000,
  with labels and a value-based seed for lookalikes.
- **Google sync** (`sync/google_sync/`) sends the all-customers list to Google Ads Customer Match
  through the Data Manager API.
- **Safety checks**: nothing is uploaded unless today's data loaded, every assertion passed, and no
  audience shrank by more than half. Every sync has a `--dry-run`.

Readable personal data stays in the `<client>_staging` dataset. Everything sent to Meta and Google
is normalised and SHA-256 hashed in SQL first.

## Getting started

1. Get step 1 loading a store into `<client>_bronze`.
2. Replace the placeholders: `your-gcp-project`, the `demo` client in `includes/clients.js`,
   `sync/config/demo.yaml`, `sync/google_sync/google_config/demo.yaml`, region and timezone.
3. Follow `SETUP.md`: section 12 for the one-time setup, 13 for Meta, 14 for Google.
4. Calibrate the RFM thresholds from your own order history (SETUP.md section 11). The values in
   `clients.js` are examples only.

## Building it with Claude Code

`CLAUDE.md` gives a coding assistant the context it needs. Work one stage at a time (Dataform,
then Meta, then Google) and run every sync with `--dry-run` before the first live upload.
