# shopify-audience-sync — context for coding assistants

## What this is
A Google Cloud pipeline that rebuilds customer audiences from Shopify data daily (Dataform) and
syncs them weekly to Meta Custom Audiences and Google Ads Customer Match. Raw Shopify data comes
from the separate shopify-bigquery-ingest job. Full human guide: `SETUP.md`.

## Daily pipeline
| Time (London) | What |
|---|---|
| 05:15 | Ingest job loads Shopify into `<client>_bronze` |
| 06:00 | Dataform rebuilds `<client>_staging` and `<client>_audiences` |
| 06:30 Mon | Meta sync and Google sync push to the ad platforms |

## Layout
```
definitions/   Dataform SQL models (staging, audiences, assertions)
includes/      clients.js (all per-client settings), audiences.js, sql.js (normalise + hash helpers)
sync/          Meta sync: sync.py, meta.py, create_audiences.py, config/<client>.yaml
sync/google_sync/  Google sync: sync_google.py, google_config/<client>.yaml
scripts/       setup, deploy and run-now helpers (set PROJECT before running)
```

## Placeholders to replace
`your-gcp-project`, client key `demo`, `YOUR_AD_ACCOUNT_ID`, `YOUR_GOOGLE_ADS_CUSTOMER_ID`,
`YOUR_MCC_ID`, `YOUR_CHANNEL_ID` (Cloud Monitoring notification channel), `you@example.com`,
region `europe-west2`, timezone `Europe/London`. Meta audience IDs are filled in after
`python sync/create_audiences.py --client <key> --yes`.

## Secrets (Secret Manager only, never in the repo or chat)
- `meta-token`: Meta system user token with ads_management on the ad account
- `google-ads-oauth-credentials`: YAML with developer_token, client_id, client_secret,
  refresh_token, login_customer_id. The OAuth token needs both the `adwords` and `datamanager` scopes.
- a GitHub token for Dataform's repository connection

## Google Ads
Upload uses the Data Manager API (`audienceMembers:ingest`), not OfflineUserDataJobService,
because Explorer-level developer tokens can't use the latter.

## Rules
- Readable personal data only ever lives in `<client>_staging`. Audience tables hold hashes only.
- The sync service accounts read `<client>_audiences` only. Don't grant project-wide Editor/Viewer.
- Run every sync with `--dry-run` after any change. Never bypass the safety checks in code;
  `--allow-shrink` exists for one-off genuine drops.
- The Meta sync only touches audiences whose names start with the configured prefix and never
  those on `protected_audience_ids`.
- Pause and ask before anything that changes permissions, creates cloud resources, or uploads to
  Meta or Google.
