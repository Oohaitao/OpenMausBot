import unittest

from services.service_health import worker_assignment, worker_health


class WorkerHealthTests(unittest.TestCase):
    def test_duty_is_independent_of_cache_contents(self):
        flag = "QUANT_LIVE_EXECUTION_OWNER"
        self.assertEqual(worker_assignment({}), "core")
        self.assertEqual(worker_assignment({}, flag), "unassigned")
        self.assertEqual(worker_assignment({flag: "other"}, flag), "external")
        self.assertEqual(worker_assignment({flag: "openmausbot"}, flag), "assigned")
        self.assertEqual(worker_assignment({flag: "openmausbot"}, flag, "live"), "disabled")
        self.assertEqual(worker_assignment({flag: "openmausbot", "QUANT_LIVE_EXECUTION_ENABLED": "true"},
                                           flag, "live"), "assigned")

    def test_rejects_broken_clocks_and_stale_evidence_by_producer_ttl(self):
        self.assertEqual(worker_health("worker", {}, 100)["heartbeat"], "missing")
        self.assertEqual(worker_health("worker", None, 100)["heartbeat"], "read_error")
        for value in (False, -1, 0, 4.3, "10", 101, 10**20):
            result = worker_health("worker", {"observed_at": value}, 100)
            self.assertEqual(result, {"heartbeat": "invalid", "status": "unknown"})
        for name, ttl in (("worker", 180), ("signalWorker", 120), ("shadowRiskWorker", 15),
                          ("matchingWorker", 90), ("newsWorker", 300), ("memoryWorker", 180)):
            key = "timestamp" if name in {"signalWorker", "newsWorker"} else "observed_at"
            beat = {key: 100, "error": False}
            self.assertEqual(worker_health(name, beat, 100+ttl)["heartbeat"], "fresh")
            self.assertEqual(worker_health(name, beat, 101+ttl),
                             dict(heartbeat="expired", status="unknown", observedAt=100))

    def test_cycle_heartbeat_cannot_cover_another_mode(self):
        heartbeat = {"observed_at": 7, "modes": {"shadow": {"failures": 1}}}
        self.assertEqual(worker_health("liveCycleWorker", heartbeat, 8, "live"),
                         dict(status="unknown", heartbeat="mode_missing", observedAt=7))
        result = worker_health("shadowCycleWorker", heartbeat, 8, "shadow")
        self.assertEqual((result["heartbeat"], result["status"]), ("fresh", "unavailable"))

    def test_reports_only_safe_worker_counters_and_separates_source_degradation(self):
        beat = dict(observed_at=100, processed=3, accounts=True, unexpected=9, failures=-1,
                    error="private text should not reach the owner dashboard")
        row = worker_health("factorWorker", beat, 120)
        self.assertEqual(row["counters"], {"processed": 3})
        self.assertEqual((row["status"], row["heartbeat"]), ("unavailable", "fresh"))
        self.assertNotIn("private", str(row))
        news = worker_health("newsWorker", dict(timestamp=100, error=False,
            counts=dict(sources=3, failed_sources=1, failed_steps=0)), 120)
        self.assertEqual((news["status"], news["heartbeat"]), ("unavailable", "fresh"))
        self.assertEqual(news["counters"]["failed_sources"], 1)
