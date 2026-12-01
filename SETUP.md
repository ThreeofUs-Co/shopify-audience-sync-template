# Shopify audience sync: setup and running guide

Plain-English notes on how the audience layer works and how to look after it.
Google Cloud project `your-gcp-project`, region `europe-west2`.

Sections 1–2 explain the project, 3–6 cover running and looking after it in Google Cloud,
7–11 explain the logic, **13 is the weekly Meta sync**, and **14 is the weekly Google Customer Match sync**.

---

## 1. What this project does

Every morning the separate `shopify-to-bq` job replaces the Shopify tables in `demo_bronze`.
This project (Dataform) then rebuilds:

| Dataset | What's in it | Personal data? |
|---|---|---|
| `demo_staging` | `stg_customers`, `stg_orders`, `customer_rfm`, plus the data checks (`assert_*`) | **Yes, readable.** Keep access tight. |
| `demo_audiences` | One table per audience (`aud_*`) and `audience_summary` | **No.** SHA-256 hashes only |

Audiences (platform-neutral; the Meta names, IDs and labels are in `sync/config/demo.yaml`, section 13):

| Table | Who's in it |
|---|---|
| `aud_value_seed` | Every eligible buyer, `value_gbp` = net revenue x margin |
| `aud_high_value` | Bought in the last 360 days, and meets the high-value bar |
| `aud_low_value` | Bought in the last 360 days, below the bar |
| `aud_at_risk` | Last bought 361–720 days ago, meets the bar |
| `aud_disengaged` | Last bought over 720 days ago, or 361–720 days ago below the bar |
| `aud_subscribers_never_purchased` | Email subscribers with no orders |
| `aud_q4_shoppers` | Eligible buyers with a purchase between 1 Nov and 24 Dec in a recent season (see below) |

The **high-value bar** is 3+ purchase days or £250+ net revenue within the last 36 months.
Recency (days since last purchase) decides active / lapsing / lapsed; the bar decides
high value or not:

|                         | Meets the bar | Below the bar |
|---|---|---|
| **Active** (≤ 360 days)   | High value    | Low value     |
| **Lapsing** (361–720 days) | At risk      | Disengaged    |
| **Lapsed** (> 720 days)   | Disengaged    | Disengaged    |

So every eligible buyer is in **exactly one** of the four RFM audiences (a data check
enforces this). The value seed overlaps them on purpose.

### Q4 shoppers

Eligible buyers (same consent, email-or-phone and "real purchase" rules as the RFM audiences)
with at least one purchase between **1 November and 24 December** (London date) in:

- the last **3 finished** seasons, plus
- the **current season while it's in progress** (1 Nov – 24 Dec this year).

| Date | Seasons counted |
|---|---|
| 31 Oct 2026 | 2023, 2024, 2025 |
| 1 Nov – 24 Dec 2026 | 2023, 2024, 2025, + 2026 so far |
| 25 Dec 2026 – 31 Oct 2027 | 2024, 2025, 2026 |
| 1 Nov 2027 onwards | 2024, 2025, 2026, + 2027 so far |

It rolls over automatically, so nothing needs doing each year. It overlaps the RFM audiences
on purpose (like the value seed), so it isn't part of the "exactly one RFM audience" check. It
does have the usual checks: hashed only, no duplicates, email or phone, consent.

Settings are `q4Shoppers` in `includes/clients.js`: `windowStart` / `windowEnd` (month and
day), `finishedSeasons` (3), and `includeSeasonInProgress` (true). The window must sit within
one calendar year.

All settings (consent rule, exclusions, VAT/FX rates, RFM thresholds) are in
`includes/clients.js`, with comments explaining each one.

## 2. Running it on your laptop

From this folder, in the terminal:

```
dataform compile     # checks the project for mistakes, touches nothing
dataform run         # rebuilds everything in BigQuery and runs all checks
```

`dataform run` stops before building anything unless the Shopify data was loaded
**today** (London time). That's the `assert_bronze_is_fresh` check.

If you get a login error, run `gcloud auth application-default login` and try again.

To see audience sizes over time, run this in BigQuery:

```sql
SELECT run_date, audience_key, members, total_value_gbp
FROM `your-gcp-project.demo_audiences.audience_summary`
WHERE row_type = 'audience'
ORDER BY run_date DESC, audience_key;
```

## 3. Running daily in Google Cloud

Nothing on your laptop needs to be on. Every morning Google Cloud takes the code from
GitHub and runs it.

| Piece | Name | What it does |
|---|---|---|
| GitHub repo | Your copy of this repo | Holds the code. Whatever is on `main` is what runs. |
| Dataform repository | `shopify-audience-sync` (BigQuery → Dataform) | Connects Google Cloud to the GitHub repo |
| GitHub token | Secret `dataform-github-token` | Lets Dataform read the repo. **Set an expiry and renew it before then.** |
| Release configuration | `demo-daily`, **05:45** London | Takes the latest `main` and prepares it for client `demo` |
| Workflow configuration | `demo-daily-run`, **06:00** London | Runs everything (about 30 seconds) |
| Service account | `dataform-audiences@your-gcp-project.iam.gserviceaccount.com` | The "robot user" that runs the queries |
| Alert | "Dataform audience run failed (shopify-audience-sync)" | Emails you@example.com if a run fails |
| Alert | "Audiences not refreshed (shopify-audience-sync)" | Emails you@example.com if **no** run has succeeded for 25 hours (catches a run that never started, about 07:00 the next day) |

### The morning timeline

| London time | What happens |
|---|---|
| 05:15 | `shopify-to-bq` starts (separate pipeline) |
| ~05:20 | Shopify tables in `demo_bronze` replaced (a run takes about 5 minutes) |
| 05:45 | Dataform takes the latest code from GitHub |
| 06:00 | Dataform rebuilds staging, audiences and the summary, and runs all checks |
| ~06:01 | Done |

### How it avoids running before the Shopify data has landed

1. **Time buffer.** The Shopify job normally finishes by about 05:20, leaving a 40-minute gap
   before 06:00.
2. **The freshness check (the real safeguard).** Every model waits for `assert_bronze_is_fresh`,
   which checks that the Shopify tables were loaded **today** (London date). If the Shopify job
   failed or is running late, the check fails, **nothing is rebuilt** (yesterday's audiences stay
   exactly as they were), and you get the failure email.
3. **Catching up.** Once the Shopify job has finished, run it again by hand (see "Run it now" below).

If the Shopify job ever moves later than about 05:40, move both Dataform times later too:
BigQuery → Dataform → `shopify-audience-sync` → **Releases & scheduling** → edit `demo-daily` and
`demo-daily-run`. Keep the release configuration 15 minutes before the workflow configuration.

### Who can do what (least privilege)

| Account | Access |
|---|---|
| `dataform-audiences` (service account) | Read `demo_bronze`. Read and write `demo_staging` and `demo_audiences`. Run BigQuery queries. **Nothing else**: it can't create datasets, read secrets or touch other projects. |
| Dataform service agent (`service-PROJECT_NUMBER@gcp-sa-dataform...`) | Google's own Dataform robot. Reads **only** the GitHub token secret, and is allowed to act as `dataform-audiences` (*Token Creator* + *Service Account User* on that one account). |
| `meta-sync` (service account) | Runs the Meta sync. Read `{client}_audiences` (hashes only). Write `{client}_sync` (the run log). Run BigQuery queries. Read **only** the `meta-token` secret. No access to staging, bronze or any other secret. |
| `sync-scheduler` (service account) | Used by Cloud Scheduler. Can **only** start the meta sync and watchdog jobs. |
| `google-sync` (service account) | Runs the Google Customer Match sync. Read `{client}_audiences`. Run BigQuery queries. Read `google-ads-oauth-credentials` secret. |

> The run log shows "Access Denied … bigquery.datasets.create" errors on every run.
> **These are expected and harmless.** Before each step Dataform tries "create the dataset if it
> doesn't exist", and the service account is deliberately not allowed to create datasets. The
> datasets already exist, so the run carries on. New clients' datasets are created by
> `scripts/schedule_client.sh`.

## 4. Later

- **Changed the code:** on your laptop run `dataform compile`, then `dataform run`. If that works,
  `git add -A && git commit -m "what changed" && git push`. Tomorrow's 05:45 picks it up
  automatically. To apply it straight away: `bash scripts/run_cloud_now.sh`
- **Run it now** (e.g. after a late Shopify load): `bash scripts/run_cloud_now.sh`
- **See what happened:** console → BigQuery → Dataform → `shopify-audience-sync` →
  **Workflow execution logs**. Click a run to see each step.
- **Audience sizes over time:** the `audience_summary` query in section 2.
- **Renew the GitHub token (before it expires):** create a new fine-grained token exactly as in
  section 12 (step 2), then Secret Manager → `dataform-github-token` → **New version** → paste.
  Nothing else changes, because Dataform always uses the latest version.
- **Add a client:**
  1. Make sure `shopify-to-bq` loads its data into `<code>_bronze`.
  2. Copy the `demo` block in `includes/clients.js`, change the key and values, then compile,
     commit and push.
  3. Run `bash scripts/schedule_client.sh <code>`. This creates its datasets, gives the service
     account access, and schedules it at 05:45/06:00.
  4. Run `bash scripts/run_cloud_now.sh <code>` to test.

## 5. When something fails (you got the email)

**"Audiences not refreshed"** means the run didn't happen at all, so there is nothing red in the
execution logs. Look at BigQuery → Dataform → `shopify-audience-sync` → **Releases & scheduling** →
`demo-daily-run`: the latest scheduled execution shows the error. "permission to act as service
account" means the Dataform service agent lost *Service Account User* on `dataform-audiences`
(section 12, step 4). Then refresh by hand with `bash scripts/run_cloud_now.sh`.

**"Dataform audience run failed"** means a run started and a step failed:

1. Open BigQuery → Dataform → `shopify-audience-sync` → **Workflow execution logs** and click the
   failed run. The failed step is shown in red.
2. Find it in this table:

| Failed step | What it means | What to do |
|---|---|---|
| `assert_bronze_is_fresh` | Shopify data wasn't loaded today | Check Cloud Run → Jobs → `shopify-to-bq` → History. Once it has run successfully, `bash scripts/run_cloud_now.sh`. |
| `assert_orders_revenue_complete` | An order has a currency with no exchange or VAT rate (e.g. first AUD order) | Add the currency to `fxToGbp` and `vatFallbackRates` in `includes/clients.js`, then push. |
| `assert_audiences_respect_consent`, `*_hashed_only`, `assert_audiences_allowed_columns_only` | A privacy rule is broken | The Meta sync refuses to run until it's fixed (no `checks_passed` row). Something in the models changed, so check recent commits. |
| `assert_rfm_audiences_exclusive` / `_exhaustive` | Someone is in two RFM audiences, or in none | A threshold or segment rule was edited incorrectly. Check `customer_rfm.js` / `rfm` settings. |
| A table step (not `assert_…`) with a SQL error | Usually the Shopify table's columns changed | Run `dataform run` locally to see the full error. |
| Run never started, or a GitHub / "authentication" error | GitHub token expired or was revoked | Renew the token (section 4). |

3. While it's broken, the audience tables keep the last good version, so nothing is half-built.

> Note: if code you pushed has a mistake that stops it compiling, the 05:45 step fails quietly
> and 06:00 runs the **previous** working code. If a change doesn't seem to have taken effect,
> check **Releases & scheduling → `demo-daily`** for a compilation error, or run
> `dataform compile` locally.

## 6. Security notes

- **No secrets are in the repo.** The GitHub token lives only in Secret Manager, and `.gitignore`
  blocks credential files. The Meta token is the Secret Manager secret
  **`meta-token`** (note the hyphens). Only `meta-sync` and you can read it
  (section 13.7).
- **`demo_staging` holds readable personal data.** Only you (project owner) and `dataform-audiences`
  can read it. The Shopify job runs as `shopify-ingest`, which can only write
  `demo_bronze` and read its own Shopify secret, and the default compute account has no Editor role. Details are in `CLOUD_SETUP.md` in
  `shopify-bigquery-ingest-template`. Don't give anyone project-wide Editor or Viewer, because both
  would grant access to `demo_staging`.

## 7. How revenue is worked out

For each order: **(total − shipping paid − gift card items − refunds), with VAT taken out,
never below £0, converted to GBP.**

- **Shipping paid** = order total − subtotal (so free-shipping codes are handled correctly).
- **VAT**: uses the real `total_tax_amount` column once the Shopify pipeline provides it.
  Until then it's estimated from `vatFallbackRates` (UK 20%, AU 10%).
  `audience_summary.tax_is_actual` shows `true` once the real figure is in use.
- **Refunds** include VAT, so the same VAT share is taken out of them too.
- **Excluded orders** (don't count at all): cancelled, voided, £0, draft orders, and orders
  with a tag matching `excludedTagPatterns` (e.g. PR gifts, replacements, wholesale). Each excluded order shows why in
  `stg_orders.exclusion_reason`.
- A **purchase** (for RFM and value) is a non-excluded order with net revenue above £0,
  so a fully refunded order isn't a purchase.

## 8. Identifiers and hashing

Identifiers are normalised to Meta's customer-list rules, then SHA-256 hashed in BigQuery:

| Identifier | Normalised as | Example |
|---|---|---|
| Email | trimmed, lowercase | `name@example.com` |
| Phone | digits only with country code | `07700 900123` → `447700900123` |
| First / last name | lowercase, letters only, titles removed | `MISS Charlotte` → `charlotte` |
| Postcode | lowercase, no spaces. UK uses area+district+sector | `SW1A 1AA` → `sw1a1` |
| Country | 2-letter code, lowercase | `GB` → `gb` |

The ingest template loads phone, postcode and country. If you load Shopify data another way,
they're picked up automatically **if the column names match one of the
paths in `identifierPaths`** in `includes/clients.js`. To check:

1. Run `dataform run`.
2. Check `audience_summary`: `with_phone` and `with_postcode` should now be above 0.
3. If they're still 0, the column names differ. Add the new names to `identifierPaths`.

A customer needs a valid **email or phone** to be in any audience.

## 9. Consent

Uses Shopify's email marketing state (`emailMarketingConsent.marketingState`).

- **Customer audiences** (value seed + RFM): everyone **except** `UNSUBSCRIBED` and
  `INVALID`. Customers who never opted in, or have no state, are included.
- **Subscribers, never purchased**: `SUBSCRIBED` only.

To tighten later, edit `consent.excludedStates` in `includes/clients.js`. For example, add
`"NOT_SUBSCRIBED", "NO_STATE"` to use subscribers only. No model changes are needed.

## 10. Deleted customers (GDPR)

Shopify has no "deleted" flag: a deleted or redacted customer simply disappears from Shopify.
Because `shopify-to-bq` **fully replaces** the bronze tables every morning, a deleted customer
is gone from `demo_bronze` the next day, so this project drops them from every audience on the
next run. The weekly Meta sync **replaces** each Meta audience with the current list
(rather than only adding people), so a deleted customer drops out of Meta at the next Monday sync
(within 7 days). For an urgent removal, run `bash scripts/run_sync_now.sh` after the next morning's
Dataform run.
Keep both "full replace" behaviours if either job is ever changed.

## 11. Recalibrate RFM after the order backfill

Run these once full order history is in. Re-run these queries about once a year, or after a big
change (a new market, a pricing change), and compare.

Once `demo_bronze.shopify_Orders` has full history, run `dataform run`, then run each query
below in BigQuery and update the matching setting.

**a) Typical repurchase interval → `repurchaseIntervalDays`**

```sql
-- Days from 1st to 2nd purchase (purchase days, excluded orders removed)
WITH d AS (
  SELECT customer_id, order_date,
         ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY order_date) AS n
  FROM (SELECT DISTINCT customer_id, order_date
        FROM `your-gcp-project.demo_staging.stg_orders` WHERE is_purchase)
), gaps AS (
  SELECT DATE_DIFF(MAX(IF(n = 2, order_date, NULL)), MAX(IF(n = 1, order_date, NULL)), DAY) AS days
  FROM d GROUP BY customer_id HAVING COUNT(*) >= 2
)
SELECT COUNT(*) AS repeat_buyers,
       APPROX_QUANTILES(days, 100)[OFFSET(50)] AS median_days,
       APPROX_QUANTILES(days, 100)[OFFSET(80)] AS p80_days,
       APPROX_QUANTILES(days, 100)[OFFSET(90)] AS p90_days
FROM gaps;
```

Set `repurchaseIntervalDays` to `median_days`. Then check the multipliers:
"active" (`interval x activeMultiplier`) should be close to `p80_days`, so most people who
come back have done so by then. "Lapsed" (`interval x lapsedMultiplier`) should be beyond
`p90_days`. Adjust `activeMultiplier` / `lapsedMultiplier` if not.

**b) Lookback window → `highValueLookbackMonths`**

The high-value bar only counts purchases in the last N months (default 24), so someone
who spent a lot five years ago isn't "high value" forever. Check how much repeat buying
a 24-month window captures:

```sql
-- For customers with 2+ purchases: how long from first to latest purchase?
SELECT
  APPROX_QUANTILES(DATE_DIFF(last_purchase_date, first_purchase_date, MONTH), 100)[OFFSET(50)] AS median_months,
  APPROX_QUANTILES(DATE_DIFF(last_purchase_date, first_purchase_date, MONTH), 100)[OFFSET(75)] AS p75_months,
  APPROX_QUANTILES(DATE_DIFF(last_purchase_date, first_purchase_date, MONTH), 100)[OFFSET(90)] AS p90_months
FROM `your-gcp-project.demo_staging.customer_rfm`
WHERE frequency >= 2;
```

- Keep the lookback at least **2–3 x `repurchaseIntervalDays`** (in months), so a regular
  customer can reach 3 purchases inside it. 24 months covers this comfortably at a
  90-day interval.
- If `p75_months` is well under 24, a shorter lookback (e.g. 12–18) makes High value more
  about current loyalty. If it's over 24, consider 36.
- Changing the lookback doesn't change who is active or lapsing (that's recency only),
  only who meets the bar.

**c) The bar itself → `highValueMinPurchases`, `highValueMinRevenueGbp`**

Run this **after** setting the lookback, because it measures within the lookback window:

```sql
SELECT
  APPROX_QUANTILES(frequency_lookback, 100)[OFFSET(90)]    AS p90_purchases,
  APPROX_QUANTILES(monetary_lookback_gbp, 100)[OFFSET(80)] AS p80_revenue,
  COUNTIF(meets_high_value_bar) / COUNT(*)                 AS share_meeting_bar_now
FROM `your-gcp-project.demo_staging.customer_rfm`;
```

- `highValueMinPurchases` → `p90_purchases` (top ~10% by purchase count; keep at least 3)
- `highValueMinRevenueGbp` → `p80_revenue`, rounded (top ~20% by spend)
- Aim for roughly 15–25% of buyers meeting the bar (`share_meeting_bar_now`).

**d) Check the result**

```sql
SELECT segment, COUNT(*) AS customers, ROUND(AVG(monetary_gbp), 2) AS avg_spend,
       ROUND(AVG(recency_days)) AS avg_days_since_purchase
FROM `your-gcp-project.demo_staging.customer_rfm`
GROUP BY segment ORDER BY customers DESC;
```

Rough sense check for a typical brand with full history: Disengaged is the largest group
(most past buyers haven't bought recently), High value 5–15% of buyers, At risk 3–10%,
Low value 10–25%. Commit the new settings with a message
like "Recalibrate RFM thresholds on full order history".

**e) Model a change before making it.** To see the counts under different settings without
changing anything, ask for a "scenario query". It rebuilds the segments from `stg_orders` for
several settings side by side, keeping only people eligible for the audiences.

## 12. One-time setup

What to set up, in order.

1. **GitHub repo**: your copy of this repo, with the Dataform project at the
   repo root (Dataform requires `workflow_settings.yaml` at the top level). Other folders, such
   as `scripts/` and the later `sync/`, are ignored by Dataform.
2. **GitHub token**: github.com → profile picture → Settings → Developer settings → Personal
   access tokens → **Fine-grained tokens** → Generate new token.
   Resource owner **your organisation**, expiry 1 year, **Only select repositories** →
   your copy of this repo, Repository permissions → **Contents: Read and write**.
3. **Secret Manager**: secret `dataform-github-token` (stored in europe-west2 only), with
   the token added as a version in the console. The Dataform service agent has *Secret Accessor*
   on this one secret only.
4. **Service account** `dataform-audiences`, with *BigQuery Job User* on the project, *READER* on
   `demo_bronze`, and *WRITER* on `demo_staging` and `demo_audiences`. The Dataform service agent has
   *Service Account Token Creator* **and** *Service Account User* on it, so it can run as it.
   Both are needed: without *Service Account User*, the 06:00 schedule is refused with
   "permission to act as service account".
5. **Dataform repository** `shopify-audience-sync` (europe-west2), connected to the GitHub URL over
   HTTPS with the secret above, default branch `main`, service account `dataform-audiences`.
6. **Release configuration** `demo-daily`: branch `main`, variable `client = demo`, 05:45
   Europe/London.
7. **Workflow configuration** `demo-daily-run`: uses `demo-daily`, all actions, service account
   `dataform-audiences`, 06:00 Europe/London.
8. **Alert**: Cloud Monitoring email channel to your address, and a log-based alert policy,
   "Dataform audience run failed (shopify-audience-sync)", matching
   `resource.type="dataform.googleapis.com/Repository" AND jsonPayload.terminalState="FAILED"`.
   It sends at most one email an hour. Test it by running a deliberately broken run.
   To change the email address: console → Monitoring → Alerting → Edit notification channels.
9. **"Not refreshed" alert**: log-based metric `dataform_run_succeeded`
   (`resource.type="dataform.googleapis.com/Repository" AND jsonPayload.terminalState="SUCCEEDED"`),
   and the alert policy "Audiences not refreshed (shopify-audience-sync)" with the PromQL condition
   `(sum(increase(logging_googleapis_com:user_dataform_run_succeeded[25h])) or vector(0)) < 1`.
   25 hours is the longest window Google allows for this kind of alert. With more than one client,
   a success from any client keeps it quiet, so give each client its own copy (filter on the
   workflow) when a second client goes live.
10. **Meta sync**: created by `bash scripts/setup_sync.sh demo`, which is safe to re-run.
    It sets up the `meta-sync` and `sync-scheduler` service accounts, the `demo_sync.meta_sync_log`
    table, the `demo-meta-sync` and `demo-meta-sync-watchdog` jobs, the two schedules (created paused),
    and two alerts to your email channel.
    **The alerts fire when a job run ends as "failed"** (`run.googleapis.com/job/completed_execution_count`,
    `result="failed"`), the same method as the Shopify alert. The job ends as failed whenever it is
    blocked, fails or crashes. The watchdog ends as failed when there was no complete sync that week.
    - **Lesson from testing:** a brand-new alert policy may not fire for its first few minutes.
      The first test ran 1–2 minutes after the alerts were created and sent nothing; the same alerts
      worked an hour later. When testing a new alert, **wait about 10 minutes** after creating it.
    - Log-match alerts were dropped for the sync: each failure writes two matching error entries,
      so each failure sent two emails.

## 13. Weekly Meta sync

Every Monday at **06:30** London time a Cloud Run job, `demo-meta-sync`, checks that this morning's
audiences were built and passed every check. It then **replaces** each Meta custom audience with
this week's list, and writes one log row per audience. If anything looks wrong it uploads
**nothing** and emails you. The code is in `sync/`. Dataform ignores that folder.

### 13.1 How it works

| London time (Mondays) | What happens |
|---|---|
| 06:00 | Dataform rebuilds the audiences (section 3). If every check passes, it writes today's row in `demo_audiences.checks_passed`. |
| 06:30 | `demo-meta-sync-weekly` and `demo-google-sync-weekly` (Cloud Scheduler) start their jobs |
| ~06:32 | Done (Meta ~1.5 min, Google ~1 min) |
| Tue 09:00 | `demo-meta-sync-watchdog` checks that a complete Meta sync happened this week |

**Safety checks.** All of these must pass, otherwise nothing is uploaded:

1. Today's `audience_summary` row exists, so today's Dataform run built the audiences.
2. Today's `checks_passed` row exists, and is newer than every audience table (all 31 data checks passed).
3. No audience table is empty.
4. **No audience shrank by more than 50%** since the last successful sync (`max_shrink_pct`).
5. The Meta token works, and the custom audience and value-based audience terms are accepted.
6. Each Meta audience is ours, which means all of the following:
   - its name in Meta matches the config and starts with `sync_demo_`
   - it isn't on the protected list (lists you made by hand)
   - it belongs to ad account <AD_ACCOUNT_ID> and is a customer list
   - it's value-based only if the config says so
   - its status is **Normal**
7. Every value is a SHA-256 hash, every member has an email or phone, and every value-seed value is £0 or more.

**The upload.** Each audience is fully replaced with Meta's `usersreplace`:
- up to 10,000 people per request, all in one upload session
- it waits and retries on rate limits and temporary errors
- it sends email, phone, first name, last name, postcode and country, all already hashed in BigQuery
- the value seed also sends `value_gbp` as `LOOKALIKE_VALUE`

Replacing doesn't reset the learning phase of ad sets that use the audience. Meta then takes a
few hours to process. Until it finishes, the audience shows as "Updating" with a size of about 1,000.

**The audiences** (settings in `sync/config/demo.yaml`):

| Table | Meta audience | Meta ID | Label (group) |
|---|---|---|---|
| `aud_value_seed` | sync_demo_value_seed (value-based) | <META_AUDIENCE_ID> | General customers (Customers) |
| `aud_high_value` | sync_demo_high_value | <META_AUDIENCE_ID> | High value customers (Customers) |
| `aud_low_value` | sync_demo_low_value | <META_AUDIENCE_ID> | Low value customers (Customers) |
| `aud_at_risk` | sync_demo_at_risk | <META_AUDIENCE_ID> | At risk (Customers) |
| `aud_disengaged` | sync_demo_disengaged | <META_AUDIENCE_ID> | Disengaged (Customers) |
| `aud_subscribers_never_purchased` | sync_demo_subscribers_never_purchased | <META_AUDIENCE_ID> | Other engaged users (Engaged audiences) |
| `aud_q4_shoppers` | sync_demo_q4_shoppers | <META_AUDIENCE_ID> | none = Other audiences |

Labels are set when an audience is created (Meta's `audience_labels` field), and the weekly
upload doesn't change them. "Other audiences" has no API value, so Q4 is left unlabelled. Each
run notes in the log if a label in Meta no longer matches the config.

**Never touched:** any hand-made lists you add to `protected_audience_ids` in the config.

### 13.2 Run it now, and see what happened

```
bash scripts/run_sync_now.sh --dry-run        # every check, uploads nothing
bash scripts/run_sync_now.sh                  # real sync
bash scripts/run_sync_now.sh --allow-shrink   # real sync, accepting a >50% shrink this once
```

Each prints the result and that run's log rows. The full log is in BigQuery:

```sql
SELECT run_at, mode, audience_key, status, rows_in_table, rows_sent, rows_rejected,
       change_pct, meta_size_before_lower, message
FROM `your-gcp-project.demo_sync.meta_sync_log`
ORDER BY run_at DESC, audience_key;
```

- `mode` is `live` or `dry_run`.
- `status` is `sent`, `blocked`, `failed` or `dry_run`.
- `rows_rejected` is the rows Meta couldn't use (`num_invalid_entries`).
- `meta_response` holds Meta's full reply for each batch.
- `meta_size_before_*` is Meta's approximate size before this upload, which reflects the previous sync.

Meta's view is in Ads Manager → Audiences, or Cloud Run → Jobs → `demo-meta-sync` → History → Logs.

### 13.3 When a sync alert fires

**"Meta sync failed or blocked"** means a run ended as failed. Find the reason in the `message`
column of the log (query above), or Cloud Run → Jobs → `demo-meta-sync` → History → the failed run → Logs.

| Message says | What it means | What to do |
|---|---|---|
| No audience_summary row / No checks_passed row for today | This morning's Dataform run failed, or a data check failed | Fix it as in section 5. Once `bash scripts/run_cloud_now.sh` succeeds, run `bash scripts/run_sync_now.sh`. |
| … rebuilt/changed after the last passing checks | A later Dataform run failed a check | As above |
| … shrank X% since the last sync | An audience lost over half its people | Find out why first (Shopify load, a config change, a consent change). If it's genuine: `bash scripts/run_sync_now.sh --allow-shrink` |
| … the table is empty | An audience has nobody in it | Check the model and settings. Nothing is uploaded. |
| operation status is … Updating (300) | Meta is still processing the previous upload | Wait an hour, then `bash scripts/run_sync_now.sh` |
| operation status is … 471 / flagged | Meta flagged the audience (e.g. its name suggests health or finance) | Ads Manager → the audience → follow Meta's message. Don't upload until it's Normal. |
| Meta name is … config says … | Someone renamed the audience in Ads Manager | Rename it back, or change `name` in the config and redeploy (13.5) |
| Meta API error 190 / "Can't reach the Meta ad account" | The token was revoked or lost access | Regenerate the token (13.7) |
| terms not accepted | Terms of service withdrawn | Accept at business.facebook.com/ads/manage/customaudiences/tos/?act=<AD_ACCOUNT_ID> |
| Upload failed: … (status `failed`) | Meta refused an upload even after retries (e.g. a long rate limit) | `bash scripts/run_sync_now.sh` later. Audiences that already went through are fine. |
| Meta sync crashed: … | A bug or an unexpected reply | Send the message to whoever maintains the code. Nothing after the crash was uploaded. |

**"Meta sync didn't run this week"** means that by Tuesday 09:00, not every audience had a
successful live sync since Monday 00:00. Either Monday's run failed (you'll also have had the email
above), or the schedule didn't start it. Check Cloud Scheduler → `demo-meta-sync-weekly`: is it
**Enabled**, and what's its last result? Then run `bash scripts/run_sync_now.sh`.

A blocked run uploads nothing, so Meta keeps last week's lists. A failed run may have updated
some audiences and not others. Each audience's row in the log says which.

### 13.4 Add an audience

1. **Dataform:** add the model (the table in `definitions/audiences/audiences.js` and an entry in
   `includes/audiences.js`), using only the hash columns. The standard checks then apply
   automatically. Then `dataform compile`, `dataform run`, commit and push.
2. **Config:** add a block to `sync/config/demo.yaml`:
   - `key`, `table`
   - `meta_audience_id: ""`
   - `name: sync_demo_<something>`, lower case
   - `label`: one of `GENERAL_CUSTOMERS`, `HIGH_VALUE_CUSTOMERS`, `LOW_VALUE_CUSTOMERS`, `AT_RISK`,
     `DISENGAGED`, `QUALIFIED_LEADS`, `DISQUALIFIED_LEADS`, `APP_USERS`, `TRIAL_USERS`,
     `ENGAGED_USERS`, or `""` for Other audiences
   - `value_based: true` only for a value list
3. **Create it in Meta** (this creates an empty audience and touches nothing else):
   ```
   cd sync && .venv/bin/python create_audiences.py --client demo        # preview
   cd sync && .venv/bin/python create_audiences.py --client demo --yes  # create
   ```
   On a new laptop, first run `python3 -m venv sync/.venv && sync/.venv/bin/pip install -r sync/requirements.txt`.
4. Paste the printed ID into `meta_audience_id`, then commit and push.
5. `bash scripts/deploy_sync.sh`, then `bash scripts/run_sync_now.sh --dry-run`, then `bash scripts/run_sync_now.sh`.

The shrink check skips an audience's first sync, because there's nothing to compare against.

### 13.5 Change a setting

The config is built into the job, so **after any change in `sync/`** (including `demo.yaml`):
commit, push, then `bash scripts/deploy_sync.sh`. Then do a dry run.

### 13.6 Turn the weekly schedule on or off

Go live (after reviewing the first push):

```
gcloud scheduler jobs resume demo-meta-sync-weekly   --location=europe-west2 --project=your-gcp-project
gcloud scheduler jobs resume demo-meta-sync-watchdog --location=europe-west2 --project=your-gcp-project
```

Pause both with `pause` in place of `resume`. Pause **both**, otherwise the Tuesday check emails you.
To check: console → Cloud Scheduler. Both should show **Enabled**.

### 13.7 The Meta token

The sync uses a **system user token, set to never expire**, stored as the latest version of the
secret `meta-token`. It has `ads_management` and `ads_read` on the client's ad account. Nothing needs renewing. If it's ever revoked (for example the system user is
removed, or the app loses access), every sync fails with a Meta error 190 or "Can't reach the
Meta ad account". To regenerate it:

1. business.facebook.com → **Settings** (Business settings) → **Users → System users** → the sync's system user.
2. Check **Assigned assets** includes the ad account (<AD_ACCOUNT_ID>) with
   permission to manage campaigns. Assign it if not.
3. **Generate new token** → choose the app → expiry **Never** → tick **ads_management** and
   **ads_read** → Generate. Copy the token. It's shown only once.
4. Google Cloud console → **Secret Manager** → `meta-token` → **New version** →
   paste → Add. Then **disable** the old version.
5. `bash scripts/run_sync_now.sh --dry-run` should pass. No redeploy needed: the job always uses
   the latest version.

Never paste the token into chat, email or the repo.

### 13.8 What's in Google Cloud

Created by `bash scripts/setup_sync.sh demo` (section 12, step 10), which is safe to re-run.
Code changes use `bash scripts/deploy_sync.sh`.

| Piece | Name |
|---|---|
| Cloud Run jobs | `demo-meta-sync` (the sync), `demo-meta-sync-watchdog` (the Tuesday check, has no Meta token) |
| Schedules | `demo-meta-sync-weekly` (Mon 06:30), `demo-meta-sync-watchdog` (Tue 09:00), London time |
| Run log | `demo_sync.meta_sync_log` (no personal data) |
| Marker | `demo_audiences.checks_passed` (written by Dataform) |
| Service accounts | `meta-sync`, `sync-scheduler` (section 3, "Who can do what") |
| Alerts | "Meta sync failed or blocked — demo", "Meta sync didn't run this week — demo" → you@example.com |

---

## 14. Google Customer Match sync

Sends `aud_all_customers` (every buyer with an email or phone) to each client's Google Ads account weekly.

### 14.1 Architecture

| Component | Detail |
|---|---|
| Cloud Run job | `google-audiences-sync` / `europe-west2` |
| Service account | `google-sync@your-gcp-project.iam.gserviceaccount.com` |
| BQ source | `{client}_audiences.aud_all_customers` (hashed only) |
| Secret | `google-ads-oauth-credentials` in Secret Manager |
| Google Ads API | v26 (user list creation via `UserListService`) |
| Upload | Google Data Manager API (`datamanager.googleapis.com/v1/audienceMembers:ingest`) |
| MCC | `<MCC_ID>` |

| Client | Google Ads ID | User list |
|---|---|---|
| demo | `<GOOGLE_ADS_ID>` | `sync_demo_all_customers` |

### 14.2 OAuth credentials

The sync uses OAuth2 (not a service account). The credentials are stored as `google-ads-oauth-credentials` in Secret Manager in this YAML format:

```yaml
developer_token: "..."
client_id: "..."
client_secret: "..."
refresh_token: "..."
login_customer_id: "<MCC_ID>"
use_proto_plus: True
```

The OAuth token must include both scopes: `https://www.googleapis.com/auth/adwords` and `https://www.googleapis.com/auth/datamanager`. If you ever need to regenerate the token (e.g. the refresh token is revoked), run the OAuth flow with both scopes and push a new secret version. Never paste the token into chat, email or the repo.

To push a new version:
```bash
gcloud secrets versions add google-ads-oauth-credentials \
  --project=your-gcp-project --data-file=/path/to/creds.yaml
```

### 14.3 Run it now

```bash
bash scripts/run_google_sync_now.sh --client=demo
```

Add `--dry-run` to validate without uploading. To see logs:

```bash
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="google-audiences-sync"' \
  --project=your-gcp-project --limit=50 --format="value(jsonPayload.message)"
```

### 14.4 Schedule

Runs every **Monday 06:30 London time** alongside the Meta sync (one schedule per client, e.g. `demo-google-sync-weekly`). To pause or resume:

```bash
gcloud scheduler jobs pause   demo-google-sync-weekly --location=europe-west2 --project=your-gcp-project
gcloud scheduler jobs resume  demo-google-sync-weekly --location=europe-west2 --project=your-gcp-project
```

### 14.5 Deploy / redeploy

```bash
bash scripts/deploy_google_sync.sh
```

Safe to re-run after any change to `sync/google_sync/`.

### 14.6 Source files

| File | Purpose |
|---|---|
| `sync/google_sync/sync_google.py` | Main sync script |
| `sync/google_sync/Dockerfile` | Container image |
| `sync/google_sync/requirements.txt` | Python dependencies |
| `sync/google_sync/google_config/demo.yaml` | Example client config |
| `scripts/deploy_google_sync.sh` | Infrastructure deploy |
| `scripts/run_google_sync_now.sh` | Manual trigger |

**Consent note:** `aud_all_customers` uses `allBuyers: true` in `includes/audiences.js`, so it skips the consent filter the other audiences use. Customer Match is an ad targeting feature, so check this against your own consent position and Google's Customer Match policy. To apply the same consent rule as the other audiences, remove `allBuyers` and filter on `is_customer_audience_eligible` instead.
