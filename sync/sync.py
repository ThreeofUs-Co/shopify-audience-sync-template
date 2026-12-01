"""Weekly sync: BigQuery audiences -> Meta custom audiences (full replace via usersreplace).

    python sync.py --client demo                 # live sync
    python sync.py --client demo --dry-run       # every check, reads and validates the data, uploads nothing
    python sync.py --client demo --allow-shrink  # live, but skip the "shrank by more than X%" stop (one-off)
    python sync.py --client demo --watchdog      # alert if no successful live sync since Monday 00:00

Order of work:
  1. Safety checks (BigQuery): today's audience_summary row exists, today's checks_passed row exists
     and is newer than every audience table, no table is empty, no audience shrank too much.
  2. Safety checks (Meta): token works, custom audience terms accepted, each target audience is ours
     (name prefix, not protected, right account, right type, status normal).
  3. Upload each audience in batches (one replace session per audience).
  4. One log row per audience in the run log table.
If any step-1/2 check fails, nothing is uploaded and the job exits with an error (-> alert email).
"""
import argparse
import datetime as dt
import json
import os
import random
import re
import sys
import uuid
from pathlib import Path

import yaml
from google.cloud import bigquery

from meta import Meta, MetaError, get_token

HASH_COLUMNS = ["email_sha256", "phone_sha256", "first_name_sha256", "last_name_sha256", "postcode_sha256", "country_sha256"]
META_SCHEMA = ["EMAIL", "PHONE", "FN", "LN", "ZIP", "COUNTRY"]
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_RESPONSE_CHARS = 100_000


# ---------------------------------------------------------------- logging
def log(severity, event, message, **fields):
    """One JSON line per event. Cloud Logging reads severity/message; alerts match on severity>=ERROR."""
    print(json.dumps({"severity": severity, "event": event, "message": message, **fields}, default=str), flush=True)


class Blocked(Exception):
    """A safety check failed: upload nothing."""


# ---------------------------------------------------------------- config
def load_config(client):
    cfg = yaml.safe_load((Path(__file__).parent / "config" / f"{client}.yaml").read_text())
    keys = [a["key"] for a in cfg["audiences"]]
    if len(keys) != len(set(keys)):
        raise ValueError("Duplicate audience key in config")
    return cfg


# ---------------------------------------------------------------- BigQuery
class Bq:
    def __init__(self, cfg):
        self.cfg = cfg
        self.client = bigquery.Client(project=cfg["bq_project"])
        self.ds = f"{cfg['bq_project']}.{cfg['audiences_dataset']}"

    def query(self, sql, **params):
        qp = [bigquery.ScalarQueryParameter(k, "STRING", v) for k, v in params.items()]
        return list(self.client.query(sql, job_config=bigquery.QueryJobConfig(query_parameters=qp)).result())

    def preflight(self):
        """Returns per-audience row counts and the previous live sync size. Raises Blocked."""
        cfg, tz = self.cfg, self.cfg["timezone"]
        problems = []

        summary = self.query(f"""
            SELECT MAX(run_at) AS run_at FROM `{self.ds}.audience_summary`
            WHERE run_date = CURRENT_DATE(@tz) AND client = @client""", tz=tz, client=cfg["client"])[0].run_at
        checks = self.query(f"""
            SELECT MAX(run_at) AS run_at FROM `{self.ds}.checks_passed`
            WHERE run_date = CURRENT_DATE(@tz) AND client = @client""", tz=tz, client=cfg["client"])[0].run_at
        tables = {r.table_id: r.modified for r in self.query(f"""
            SELECT table_id, TIMESTAMP_MILLIS(last_modified_time) AS modified FROM `{self.ds}.__TABLES__`""")}

        if summary is None:
            problems.append("No audience_summary row for today: this morning's Dataform run didn't build the audiences.")
        if checks is None:
            problems.append("No checks_passed row for today: at least one Dataform data check failed (or the run didn't happen).")
        if summary and checks and summary > checks:
            problems.append(f"Audiences were rebuilt at {summary} after the last passing checks ({checks}): a later run failed a check.")
        for a in cfg["audiences"]:
            mod = tables.get(a["table"])
            if mod is None:
                problems.append(f"Table {a['table']} does not exist.")
            elif checks and mod > checks:
                problems.append(f"Table {a['table']} changed at {mod}, after the last passing checks ({checks}).")

        counts = {}
        if not any("does not exist" in p for p in problems):
            union = " UNION ALL ".join(
                f"SELECT '{a['key']}' AS k, COUNT(*) AS n FROM `{self.ds}.{a['table']}`" for a in cfg["audiences"])
            counts = {r.k: r.n for r in self.query(union)}
        previous = {r.audience_key: r.rows_sent for r in self.query(f"""
            SELECT audience_key, ARRAY_AGG(rows_sent ORDER BY run_at DESC LIMIT 1)[OFFSET(0)] AS rows_sent
            FROM `{cfg['log_table']}`
            WHERE client = @client AND mode = 'live' AND status = 'sent'
            GROUP BY audience_key""", client=cfg["client"])}
        return problems, counts, previous, {"summary_run_at": summary, "checks_passed_at": checks}

    def read(self, a):
        cols = HASH_COLUMNS + (["value_gbp"] if a.get("value_based") else [])
        return list(self.client.query(f"SELECT {', '.join(cols)} FROM `{self.ds}.{a['table']}`").result())

    def write_log(self, rows):
        errors = self.client.insert_rows_json(self.cfg["log_table"], rows)
        if errors:
            raise RuntimeError(f"Could not write the run log: {errors}")


def to_meta_rows(a, rows):
    """BigQuery rows -> Meta multi-key data rows. Validates every value; raises Blocked on bad data."""
    data = []
    for r in rows:
        cells = [r[c] or "" for c in HASH_COLUMNS]
        if not all(c == "" or HASH_RE.match(c) for c in cells):
            raise Blocked(f"{a['key']}: a value is not a SHA-256 hash. Nothing uploaded.")
        if not (cells[0] or cells[1]):
            raise Blocked(f"{a['key']}: a member has no email or phone hash. Nothing uploaded.")
        if a.get("value_based"):
            v = r["value_gbp"]
            if v is None or float(v) < 0:
                raise Blocked(f"{a['key']}: a value_gbp is missing or negative. Nothing uploaded.")
            cells.append(round(float(v), 2))
        data.append(cells)
    return data


# ---------------------------------------------------------------- Meta checks
def meta_preflight(cfg, meta, dry_run):
    """Returns (problems, info per audience key, account info)."""
    problems, info = [], {}
    acct = meta.get(f"act_{cfg['ad_account_id']}", fields="name,account_status,tos_accepted")
    tos = acct.get("tos_accepted") or {}
    if tos.get("custom_audience_tos") != 1:
        problems.append(f"Custom audience terms not accepted on act_{cfg['ad_account_id']} (tos_accepted={tos}).")
    if any(a.get("value_based") for a in cfg["audiences"]) and tos.get("value_based_custom_audience_tos") != 1:
        problems.append(f"Value-based audience terms not accepted on act_{cfg['ad_account_id']} (tos_accepted={tos}).")

    protected = {str(i) for i in cfg.get("protected_audience_ids", [])}
    fields = ("name,account_id,subtype,is_value_based,operation_status,delivery_status,"
              "approximate_count_lower_bound,approximate_count_upper_bound,time_content_updated,audience_labels")
    for a in cfg["audiences"]:
        aid = str(a.get("meta_audience_id") or "")
        if not a["name"].startswith(cfg["audience_name_prefix"]):
            problems.append(f"{a['key']}: config name '{a['name']}' must start with '{cfg['audience_name_prefix']}'.")
        if not aid:
            info[a["key"]] = {"not_created": True}
            if not dry_run:
                problems.append(f"{a['key']}: no meta_audience_id in config (create it with create_audiences.py).")
            continue
        if aid in protected:
            problems.append(f"{a['key']}: audience {aid} is on the protected list. Refusing to touch it.")
            continue
        try:
            m = meta.get(aid, fields=fields)
        except MetaError as e:
            problems.append(f"{a['key']}: can't read Meta audience {aid}: {e}")
            continue
        info[a["key"]] = m
        status = (m.get("operation_status") or {}).get("code")
        checks = [
            (m.get("name") == a["name"], f"Meta name is '{m.get('name')}', config says '{a['name']}'"),
            (str(m.get("account_id")) == cfg["ad_account_id"], f"belongs to account {m.get('account_id')}"),
            (m.get("subtype") == "CUSTOM", f"subtype is {m.get('subtype')}, not CUSTOM"),
            (bool(m.get("is_value_based")) == bool(a.get("value_based")), "value-based setting doesn't match config"),
            (status == 200, f"operation status is {m.get('operation_status')}"),
        ]
        problems += [f"{a['key']} ({aid}): {msg}" for ok, msg in checks if not ok]
    return problems, info, acct


def labels_note(a, m):
    want = (a.get("label") or "").lower()
    got = json.dumps(m.get("audience_labels") or []).lower()  # Meta returns labels in lower case
    if want and want not in got:
        return f"Label in Meta is {got}, config says {want}. "
    return ""


# ---------------------------------------------------------------- upload
def upload(cfg, meta, a, data):
    """One usersreplace session for one audience. Returns (received, invalid, batches, session_id, responses)."""
    schema = META_SCHEMA + (["LOOKALIKE_VALUE"] if a.get("value_based") else [])
    size = int(cfg["batch_size"])
    batches = [data[i:i + size] for i in range(0, len(data), size)]
    session_id = random.randint(1, 2**62)
    responses = []
    for seq, batch in enumerate(batches, start=1):
        resp = meta.post(
            f"{a['meta_audience_id']}/usersreplace",
            payload=json.dumps({"schema": schema, "data": batch}),
            session=json.dumps({
                "session_id": session_id,
                "batch_seq": seq,
                "last_batch_flag": seq == len(batches),
                "estimated_num_total": len(data),
            }),
        )
        responses.append({"batch_seq": seq, **resp})
        log("INFO", "META_BATCH_SENT", f"{a['key']}: batch {seq}/{len(batches)} sent",
            audience=a["key"], received=resp.get("num_received"), invalid=resp.get("num_invalid_entries"))
    return session_total(responses, "num_received"), session_total(responses, "num_invalid_entries"), \
        len(batches), session_id, responses


def session_total(responses, field):
    """Meta reports num_received as a running total for the session (10000, 20000, 29398), so the
    last batch holds the total. If a field ever goes down between batches it is per-batch: sum it."""
    values = [int(r.get(field) or 0) for r in responses]
    return values[-1] if values == sorted(values) else sum(values)


# ---------------------------------------------------------------- main flows
def run_sync(cfg, dry_run, allow_shrink):
    run_id = os.environ.get("CLOUD_RUN_EXECUTION") or f"local-{uuid.uuid4().hex[:8]}"
    run_at = dt.datetime.now(dt.timezone.utc).isoformat()
    mode = "dry_run" if dry_run else "live"
    bq = Bq(cfg)
    log_rows = {a["key"]: {
        "run_id": run_id, "run_at": run_at, "client": cfg["client"], "mode": mode,
        "audience_key": a["key"], "table_name": a["table"], "meta_audience_id": str(a.get("meta_audience_id") or ""),
        "meta_audience_name": a["name"], "status": None, "rows_in_table": None, "rows_sent": 0,
        "rows_received": None, "rows_rejected": None, "batches": 0, "session_id": None,
        "previous_rows_sent": None, "change_pct": None, "meta_size_before_lower": None,
        "meta_size_before_upper": None, "message": "", "meta_response": None,
    } for a in cfg["audiences"]}

    def finish(status_for_all=None, message_for_all=""):
        for r in log_rows.values():
            if status_for_all:
                r["status"] = status_for_all
                r["message"] = (message_for_all + " " + r["message"]).strip()
        bq.write_log(list(log_rows.values()))

    log("INFO", "META_SYNC_START", f"Meta sync ({mode}) for {cfg['client']}", run_id=run_id, allow_shrink=allow_shrink)

    # 1. BigQuery checks
    problems, counts, previous, bq_info = bq.preflight()
    for a in cfg["audiences"]:
        r, n, prev = log_rows[a["key"]], counts.get(a["key"]), previous.get(a["key"])
        r["rows_in_table"], r["previous_rows_sent"] = n, prev
        if n == 0:
            problems.append(f"{a['key']}: the table is empty.")
        if n is not None and prev:
            r["change_pct"] = round(100 * (n - prev) / prev, 1)
            if r["change_pct"] < -cfg["max_shrink_pct"]:
                msg = f"{a['key']} shrank {-r['change_pct']}% since the last sync ({prev:,} -> {n:,})."
                if allow_shrink:
                    r["message"] += f"Shrink allowed by --allow-shrink: {msg} "
                else:
                    problems.append(msg + " Re-run with --allow-shrink if this is expected.")

    # 2. Meta checks
    meta = Meta(get_token(cfg["meta_token_secret"], cfg["bq_project"]), cfg["graph_api_version"], log)
    try:
        meta_problems, meta_info, acct = meta_preflight(cfg, meta, dry_run)
    except MetaError as e:
        meta_problems, meta_info, acct = [f"Can't reach the Meta ad account: {e}"], {}, {}
    problems += meta_problems
    for a in cfg["audiences"]:
        m, r = meta_info.get(a["key"], {}), log_rows[a["key"]]
        r["meta_size_before_lower"] = m.get("approximate_count_lower_bound")
        r["meta_size_before_upper"] = m.get("approximate_count_upper_bound")
        if m.get("not_created"):
            r["message"] += "Meta audience not created yet. "
        elif m:
            r["message"] += labels_note(a, m)

    # Read and validate every audience before uploading anything.
    data = {}
    if not problems:
        try:
            for a in cfg["audiences"]:
                data[a["key"]] = to_meta_rows(a, bq.read(a))
        except Blocked as e:
            problems.append(str(e))

    context = {**bq_info, "ad_account": acct.get("name"), "tos_accepted": acct.get("tos_accepted")}
    if problems:
        reason = " | ".join(problems)
        log("ERROR", "META_SYNC_BLOCKED", f"Meta sync stopped before uploading anything: {reason}",
            reason=reason, run_id=run_id, **context)
        finish("blocked", "BLOCKED: " + reason)
        return 1

    if dry_run:
        for a in cfg["audiences"]:
            r = log_rows[a["key"]]
            r["status"] = "dry_run"
            r["batches"] = -(-len(data[a["key"]]) // int(cfg["batch_size"]))
            r["message"] = (r["message"] + f"Ready: {len(data[a['key']]):,} rows validated, nothing uploaded.").strip()
        finish()
        log("INFO", "META_SYNC_DRY_RUN_OK", "Dry run passed every check. Nothing was uploaded.", run_id=run_id, **context)
        return 0

    # 3. Upload
    failed = []
    for a in cfg["audiences"]:
        r = log_rows[a["key"]]
        try:
            received, invalid, n_batches, session_id, responses = upload(cfg, meta, a, data[a["key"]])
            r.update(status="sent", rows_sent=len(data[a["key"]]), rows_received=received, rows_rejected=invalid,
                     batches=n_batches, session_id=str(session_id))
            r["meta_response"] = json.dumps(responses)[:MAX_RESPONSE_CHARS]
        except MetaError as e:
            failed.append(f"{a['key']}: {e}")
            r.update(status="failed", meta_response=json.dumps(e.error)[:MAX_RESPONSE_CHARS])
            r["message"] += f"Upload failed: {e}"
            log("ERROR", "META_UPLOAD_FAILED", f"{a['key']}: {e}", audience=a["key"])
    finish()
    if failed:
        reason = " | ".join(failed)
        log("ERROR", "META_SYNC_FAILED", f"Meta sync finished with failures: {reason}", reason=reason, run_id=run_id)
        return 1
    log("INFO", "META_SYNC_SUCCEEDED", "Meta sync finished: every audience replaced.", run_id=run_id)
    return 0


def run_watchdog(cfg):
    bq = Bq(cfg)
    rows = bq.query(f"""
        SELECT COUNT(DISTINCT audience_key) AS n, MAX(run_at) AS last_run
        FROM `{cfg['log_table']}`
        WHERE client = @client AND mode = 'live' AND status = 'sent'
          AND run_at >= TIMESTAMP(DATE_TRUNC(CURRENT_DATE(@tz), WEEK(MONDAY)), @tz)""",
                    client=cfg["client"], tz=cfg["timezone"])[0]
    expected = len(cfg["audiences"])
    if rows.n < expected:
        reason = (f"No complete Meta sync since Monday 00:00 ({rows.n} of {expected} audiences sent this week). "
                  f"Check the {cfg['client']}-meta-sync job history and the 'Meta sync failed' emails.")
        log("ERROR", "META_SYNC_MISSING", reason, reason=reason)
        return 1
    log("INFO", "META_SYNC_WATCHDOG_OK", f"All {expected} audiences synced this week (last at {rows.last_run}).")
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--client", required=True)
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--allow-shrink", action="store_true")
    p.add_argument("--watchdog", action="store_true")
    args = p.parse_args()
    try:
        cfg = load_config(args.client)
        code = run_watchdog(cfg) if args.watchdog else run_sync(cfg, args.dry_run, args.allow_shrink)
    except Exception as e:  # anything unexpected still produces an alert with a reason
        log("ERROR", "META_SYNC_CRASHED", f"Meta sync crashed: {e.__class__.__name__}: {e}",
            reason=f"{e.__class__.__name__}: {e}")
        code = 1
    sys.exit(code)


if __name__ == "__main__":
    main()
