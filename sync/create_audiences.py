"""Create the Meta custom audiences listed in config/<client>.yaml that have no meta_audience_id yet.

    python create_audiences.py --client demo          # shows what it would create, creates nothing
    python create_audiences.py --client demo --yes    # creates them, prints the IDs to paste into the config

Run on your laptop (it reads the Meta token from Secret Manager with your gcloud login).
Never touches existing audiences: it refuses if an audience with the same name already exists.
The new audiences are empty until the first sync.
"""
import argparse
import json

from meta import Meta, get_token
from sync import load_config, log


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--client", required=True)
    p.add_argument("--yes", action="store_true", help="actually create them")
    args = p.parse_args()
    cfg = load_config(args.client)
    meta = Meta(get_token(cfg["meta_token_secret"], cfg["bq_project"]), cfg["graph_api_version"], log)
    act = f"act_{cfg['ad_account_id']}"

    existing = {a["name"]: a["id"] for a in meta.get_all(f"{act}/customaudiences", fields="id,name", limit=200)}
    todo = [a for a in cfg["audiences"] if not a.get("meta_audience_id")]
    if not todo:
        print("Every audience in the config already has a meta_audience_id. Nothing to create.")
        return
    clashes = [a["name"] for a in todo if a["name"] in existing]
    if clashes:
        raise SystemExit(f"Refusing: these names already exist in {act}: {clashes}. Put their IDs in the config instead.")
    bad = [a["name"] for a in todo if not a["name"].startswith(cfg["audience_name_prefix"])]
    if bad:
        raise SystemExit(f"Refusing: names must start with {cfg['audience_name_prefix']}: {bad}")

    created = {}
    for a in todo:
        params = {
            "name": a["name"],
            "subtype": "CUSTOM",
            "customer_file_source": "USER_PROVIDED_ONLY",
            "description": f"Auto-synced weekly from shopify-audience-sync ({cfg['audiences_dataset']}.{a['table']}). "
                           "Members are replaced every sync: don't edit by hand.",
        }
        if a.get("value_based"):
            params["is_value_based"] = 1
        if a.get("label"):
            params["audience_labels"] = json.dumps([a["label"]])
        if not args.yes:
            print(f"Would create: {params}")
            continue
        resp = meta.post(f"{act}/customaudiences", **params)
        created[a["key"]] = resp["id"]
        print(f"Created {a['name']}: {resp['id']}")

    if created:
        print("\nPaste these into config/%s.yaml (meta_audience_id):" % args.client)
        for k, v in created.items():
            print(f"  {k}: \"{v}\"")


if __name__ == "__main__":
    main()
