"""Exercise the real queue without starting a worker or contacting QQ."""

import json
import os
import sys
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import music_jobs as jobs


class DeliveryQueueTest(unittest.TestCase):
    def setUp(self):
        store = self.enterContext(TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {jobs.STORE_ENV: store}))
        self.directory, self.db = jobs.open_store()
        self.addCleanup(self.db.close)
        now = time.time()
        self.ids = [f"{n:032x}" for n in range(17)]
        # Equal timestamps force the cursor to use the job ID as a tie breaker.
        for job_id in reversed(self.ids):
            self.db.execute(
                "INSERT INTO jobs (job_id, request_key, request, route, fingerprint, state, "
                "created_at, finished_at, result) VALUES (?, ?, ?, ?, ?, 'finished', ?, ?, ?)",
                (job_id, job_id, json.dumps({"question": "tempo"}), json.dumps({"replyToId": job_id}),
                 "test", now - 1, now, json.dumps({"recordings": []})),
            )

    def page(self, **payload):
        return jobs.notifications(self.directory, self.db, payload)

    def test_pending_undeliverable_routes_cannot_starve_later_jobs(self):
        page = self.page()
        seen = []
        for count in (8, 8, 1):
            self.assertEqual(len(page["jobs"]), count)
            self.assertFalse(page["active"])
            seen.extend(row["job_id"] for row in page["jobs"])
            if count == 8:
                self.assertEqual(page["next_after"], seen[-1])
                page = self.page(after=page["next_after"])
        self.assertEqual(seen, self.ids)
        self.assertIsNone(page["next_after"])

    def test_claim_returns_the_bound_result_once_and_preserves_cursor(self):
        cursor = self.page()["next_after"]
        payload = {"job_id": cursor}
        claimed = jobs.claim(self.db, payload)
        self.assertTrue(claimed["claimed"])
        self.assertEqual(claimed["job"]["route"]["replyToId"], cursor)
        self.assertEqual(claimed["job"]["result"], {"recordings": []})
        self.assertEqual(claimed["job"]["question"], "tempo")
        self.assertFalse(jobs.claim(self.db, payload)["claimed"])
        jobs.mark(self.db, {**payload, "delivery": "uncertain"})
        self.assertFalse(jobs.claim(self.db, payload)["claimed"])
        self.assertEqual(self.page(after=cursor)["jobs"][0]["job_id"], self.ids[8])

    def test_bad_or_missing_cursor_cannot_skip_arbitrary_rows(self):
        for value in (None, 8, "not-a-job", "a" * 33):
            with self.assertRaises(jobs.RequestError):
                self.page(after=value)
        self.assertEqual(self.page(after="f" * 32), self.page())


if __name__ == "__main__":
    unittest.main()
