"""Weekly sync: BigQuery aud_all_customers -> Google Ads Customer Match user list.

    python sync_google.py --client demo                 # live sync
    python sync_google.py --client demo --dry-run       # validates data, uploads nothing

Order of work:
  1. Load config and Google Ads credentials from Secret Manager.
  2. Safety checks (same as the Meta sync): today's Dataform run built the audiences, every check
     passed, and the table hasn't changed since. If any fail, nothing is uploaded (exit 1).
     Then read aud_all_customers from BigQuery.
  3. Find or create the Customer Match user list in Google Ads.
  4. Upload all members (Google deduplicates; list accumulates buyers over time).
  5. Log result.
"""
import argparse
import json
import os
import random
import sys
import time
import uuid
from pathlib import Path

import yaml
import requests
from google.ads.googleads.client import GoogleAdsClient
from google.ads.googleads.errors import GoogleAdsException
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google.cloud import bigquery, secretmanager

BATCH_SIZE = 10_000  # max members per Data Manager ingest request
DATA_MANAGER_URL = "https://datamanager.googleapis.com/v1/audienceMembers:ingest"
DATA_MANAGER_SCOPE = "https://www.googleapis.com/auth/datamanager"
REQUEST_TIMEOUT = 300  # seconds per upload request
MAX_ATTEMPTS = 6       # tries per batch on rate limits / temporary errors
RETRYABLE_STATUS = {408, 429, 500, 502, 503, 504}
TIMEZONE = "Europe/London"


def log(severity, event, message, **fields):
    print(json.dumps({"severity": severity, "event": event, "message": message, **fields}, default=str), flush=True)


def load_config(client):
    path = Path(__file__).parent / "google_config" / f"{client}.yaml"
    return yaml.safe_load(path.read_text())


def get_secret(secret_name, project):
    sm = secretmanager.SecretManagerServiceClient()
    name = f"projects/{project}/secrets/{secret_name}/versions/latest"
    return sm.access_secret_version(request={"name": name}).payload.data.decode("utf-8")


def preflight(bq, cfg):
    """Same safety checks as the Meta sync: today's Dataform run built the audiences, every
    check passed, and the table hasn't changed since. Returns a list of problems (empty = OK)."""
    ds = f"{cfg['bq_project']}.{cfg['audiences_dataset']}"
    params = bigquery.QueryJobConfig(query_parameters=[
        bigquery.ScalarQueryParameter("tz", "STRING", cfg.get("timezone", TIMEZONE)),
        bigquery.ScalarQueryParameter("client", "STRING", cfg["client"]),
    ])

    def latest(table):
        sql = f"""SELECT MAX(run_at) AS run_at FROM `{ds}.{table}`
                  WHERE run_date = CURRENT_DATE(@tz) AND client = @client"""
        return list(bq.query(sql, job_config=params).result())[0].run_at

    summary, checks = latest("audience_summary"), latest("checks_passed")
    modified = {r.table_id: r.modified for r in bq.query(
        f"SELECT table_id, TIMESTAMP_MILLIS(last_modified_time) AS modified FROM `{ds}.__TABLES__`").result()}

    problems = []
    if summary is None:
        problems.append("No audience_summary row for today: this morning's Dataform run didn't build the audiences.")
    if checks is None:
        problems.append("No checks_passed row for today: at least one Dataform data check failed (or the run didn't happen).")
    if summary and checks and summary > checks:
        problems.append(f"Audiences were rebuilt at {summary} after the last passing checks ({checks}).")
    mod = modified.get(cfg["table"])
    if mod is None:
        problems.append(f"Table {cfg['table']} does not exist.")
    elif checks and mod > checks:
        problems.append(f"Table {cfg['table']} changed at {mod}, after the last passing checks ({checks}).")
    return problems


def read_bq(client, cfg):
    table = f"`{cfg['bq_project']}.{cfg['audiences_dataset']}.{cfg['table']}`"
    rows = list(client.query(f"SELECT email_sha256, phone_sha256 FROM {table}").result())
    return rows


def get_or_create_user_list(gads, customer_id, list_name):
    """Return resource_name of the named CRM_BASED user list, creating it if absent."""
    ga_service = gads.get_service("GoogleAdsService")
    query = (
        f"SELECT user_list.resource_name FROM user_list "
        f"WHERE user_list.name = '{list_name}' AND user_list.type = 'CRM_BASED' LIMIT 1"
    )
    try:
        for batch in ga_service.search_stream(customer_id=customer_id, query=query):
            for row in batch.results:
                return row.user_list.resource_name
    except GoogleAdsException as e:
        raise RuntimeError(f"Could not search user lists: {e}") from e

    ul = gads.get_type("UserList")
    ul.name = list_name
    ul.description = "Auto-synced weekly from shopify-audience-sync. All buyers."
    ul.membership_status = gads.enums.UserListMembershipStatusEnum.OPEN
    ul.crm_based_user_list.upload_key_type = (
        gads.enums.CustomerMatchUploadKeyTypeEnum.CONTACT_INFO
    )
    ul.crm_based_user_list.data_source_type = (
        gads.enums.UserListCrmDataSourceTypeEnum.FIRST_PARTY
    )
    op = gads.get_type("UserListOperation")
    op.create = ul
    resp = gads.get_service("UserListService").mutate_user_lists(
        customer_id=customer_id, operations=[op]
    )
    resource_name = resp.results[0].resource_name
    log("INFO", "GOOGLE_LIST_CREATED", f"Created user list '{list_name}'", resource_name=resource_name)
    return resource_name


def make_data_manager_session(creds_yaml):
    """Return an authorized requests.Session for the Data Manager API."""
    cfg = yaml.safe_load(creds_yaml)
    creds = Credentials(
        token=None,
        refresh_token=cfg["refresh_token"],
        client_id=cfg["client_id"],
        client_secret=cfg["client_secret"],
        token_uri="https://oauth2.googleapis.com/token",
        scopes=[DATA_MANAGER_SCOPE],
    )
    creds.refresh(Request())
    session = requests.Session()
    session.headers.update({"Authorization": f"Bearer {creds.token}"})
    return session


def post_with_retry(session, payload, batch_no):
    """POST one batch, retrying rate limits, server errors and network errors with backoff."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            resp = session.post(DATA_MANAGER_URL, json=payload, timeout=REQUEST_TIMEOUT)
        except requests.RequestException as e:
            err, retry = f"network error ({e.__class__.__name__})", True
        else:
            if resp.ok:
                return resp.json()
            err = f"Data Manager API error {resp.status_code}: {resp.text[:1000]}"
            retry = resp.status_code in RETRYABLE_STATUS
        if not retry or attempt == MAX_ATTEMPTS - 1:
            raise RuntimeError(err)
        wait = min(30 * 2 ** attempt, 600) + random.uniform(0, 5)
        log("WARNING", "GOOGLE_RETRY", f"Batch {batch_no}: {err} - retrying in {wait:.0f}s", attempt=attempt + 1)
        time.sleep(wait)


def upload_members(creds_yaml, login_customer_id, customer_id, user_list_resource, rows, dry_run):
    """Upload Customer Match members via Google Data Manager API."""
    if dry_run:
        log("INFO", "GOOGLE_DRY_RUN", f"Dry run: would upload {len(rows):,} rows (skipping).")
        return

    session = make_data_manager_session(creds_yaml)
    user_list_id = user_list_resource.split("/")[-1]

    destination = {
        "reference": "dest1",
        "loginAccount": {"accountType": "GOOGLE_ADS", "accountId": login_customer_id},
        "operatingAccount": {"accountType": "GOOGLE_ADS", "accountId": customer_id},
        "productDestinationId": user_list_id,
    }

    total_sent = 0
    for i in range(0, len(rows), BATCH_SIZE):
        batch = rows[i : i + BATCH_SIZE]
        audience_members = []
        for row in batch:
            identifiers = []
            if row["email_sha256"]:
                identifiers.append({"emailAddress": row["email_sha256"]})
            if row["phone_sha256"]:
                identifiers.append({"phoneNumber": row["phone_sha256"]})
            if identifiers:
                audience_members.append({"userData": {"userIdentifiers": identifiers}})

        if not audience_members:
            continue

        payload = {
            "destinations": [destination],
            "audienceMembers": audience_members,
            "encoding": "HEX",
            "termsOfService": {"customerMatchTermsOfServiceStatus": "ACCEPTED"},
        }
        result = post_with_retry(session, payload, i // BATCH_SIZE + 1)
        total_sent += len(audience_members)
        log("INFO", "GOOGLE_BATCH_SENT",
            f"Batch {i // BATCH_SIZE + 1}: {len(audience_members):,} members sent",
            request_id=result.get("requestId"), total_so_far=total_sent)

    log("INFO", "GOOGLE_UPLOAD_COMPLETE",
        f"Uploaded {total_sent:,} members via Data Manager API",
        user_list=user_list_resource)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--client", required=True)
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    run_id = os.environ.get("CLOUD_RUN_EXECUTION") or f"local-{uuid.uuid4().hex[:8]}"
    mode = "dry_run" if args.dry_run else "live"

    try:
        cfg = load_config(args.client)
        log("INFO", "GOOGLE_SYNC_START", f"Google sync ({mode}) for {cfg['client']}", run_id=run_id)

        creds_yaml = get_secret(cfg["google_ads_credentials_secret"], cfg["bq_project"])
        gads = GoogleAdsClient.load_from_string(creds_yaml, version="v26")

        bq = bigquery.Client(project=cfg["bq_project"])
        problems = preflight(bq, cfg)
        if problems:
            reason = " | ".join(problems)
            log("ERROR", "GOOGLE_SYNC_BLOCKED", f"Google sync stopped before uploading anything: {reason}",
                reason=reason, run_id=run_id)
            sys.exit(1)

        rows = read_bq(bq, cfg)
        log("INFO", "GOOGLE_BQ_READ", f"Read {len(rows):,} customers from BigQuery",
            client=cfg["client"], rows=len(rows))

        if not rows:
            log("ERROR", "GOOGLE_SYNC_BLOCKED", "aud_all_customers is empty — aborting.")
            sys.exit(1)

        user_list_resource = get_or_create_user_list(
            gads, cfg["google_ads_customer_id"], cfg["user_list_name"]
        )

        upload_members(
            creds_yaml,
            cfg["login_customer_id"],
            cfg["google_ads_customer_id"],
            user_list_resource,
            rows,
            args.dry_run,
        )

        log("INFO", "GOOGLE_SYNC_SUCCEEDED",
            f"Google sync finished: {len(rows):,} customers uploaded.",
            run_id=run_id, mode=mode)
        sys.exit(0)

    except GoogleAdsException as e:
        for error in e.failure.errors:
            log("ERROR", "GOOGLE_ADS_ERROR", str(error.message),
                code=error.error_code, run_id=run_id)
        sys.exit(1)
    except Exception as e:
        log("ERROR", "GOOGLE_SYNC_CRASHED", f"{e.__class__.__name__}: {e}", run_id=run_id)
        sys.exit(1)


if __name__ == "__main__":
    main()
