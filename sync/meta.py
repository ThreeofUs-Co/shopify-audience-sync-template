"""Small Meta Graph API client with retries on rate limits and temporary errors.

The token is sent in the Authorization header (never in URLs), and never logged.
"""
import json
import os
import random
import subprocess
import time

import requests

# Error codes worth waiting and retrying: temporary errors and rate limits.
RETRYABLE_CODES = {1, 2, 4, 17, 32, 341, 613, 80003}
# Code 2650 / this subcode: another replace on the same audience is still in progress.
REPLACE_IN_PROGRESS_SUBCODE = 1870145


class MetaError(Exception):
    def __init__(self, http_status, error):
        self.http_status = http_status
        self.error = error or {}
        super().__init__(
            f"Meta API error {self.error.get('code')}/{self.error.get('error_subcode')}: "
            f"{self.error.get('error_user_msg') or self.error.get('message')}"
        )

    @property
    def code(self):
        return self.error.get("code")

    @property
    def subcode(self):
        return self.error.get("error_subcode")


def get_token(secret="meta-token", project="your-gcp-project"):
    """In Cloud Run the secret is mounted as META_TOKEN. Locally, read it with gcloud."""
    token = os.environ.get("META_TOKEN")
    if token:
        return token.strip()
    out = subprocess.run(
        ["gcloud", "secrets", "versions", "access", "latest", f"--secret={secret}", f"--project={project}"],
        check=True, capture_output=True, text=True,
    )
    return out.stdout.strip()


class Meta:
    def __init__(self, token, version, log, max_attempts=6, base_wait=30, max_wait=600):
        self.base = f"https://graph.facebook.com/{version}"
        self.http = requests.Session()
        self.http.headers["Authorization"] = f"Bearer {token}"
        self.log = log
        self.max_attempts = max_attempts
        self.base_wait = base_wait
        self.max_wait = max_wait

    def get(self, path, **params):
        return self._request("GET", path, params=params)

    def post(self, path, **data):
        return self._request("POST", path, data=data)

    def get_all(self, path, **params):
        """Follow paging for list endpoints."""
        out, after = [], None
        while True:
            page = self.get(path, **params, **({"after": after} if after else {}))
            out.extend(page.get("data", []))
            after = page.get("paging", {}).get("cursors", {}).get("after")
            if not after or not page.get("paging", {}).get("next"):
                return out

    def _wait_seconds(self, resp, attempt):
        wait = min(self.base_wait * 2 ** attempt, self.max_wait)
        usage = resp.headers.get("x-business-use-case-usage") if resp is not None else None
        if usage:
            try:
                for entries in json.loads(usage).values():
                    for e in entries:
                        minutes = e.get("estimated_time_to_regain_access") or 0
                        if minutes:
                            wait = max(wait, min(minutes * 60, self.max_wait))
            except (ValueError, AttributeError):
                pass
        return wait + random.uniform(0, 5)

    def _request(self, method, path, params=None, data=None):
        url = f"{self.base}/{path}"
        for attempt in range(self.max_attempts):
            resp = None
            try:
                resp = self.http.request(method, url, params=params, data=data, timeout=300)
            except requests.RequestException as e:
                err, retry = MetaError(None, {"message": f"network error ({e.__class__.__name__})"}), True
            else:
                if resp.ok:
                    return resp.json()
                try:
                    body = resp.json().get("error", {})
                except ValueError:
                    body = {"message": resp.text[:500]}
                err = MetaError(resp.status_code, body)
                retry = (
                    resp.status_code >= 500
                    or err.code in RETRYABLE_CODES
                    or err.subcode == REPLACE_IN_PROGRESS_SUBCODE
                    or body.get("is_transient") is True
                )
            if not retry or attempt == self.max_attempts - 1:
                raise err
            wait = self._wait_seconds(resp, attempt)
            self.log("WARNING", "META_RETRY", f"{err} - retrying in {wait:.0f}s",
                     attempt=attempt + 1, path=path.split("?")[0])
            time.sleep(wait)
