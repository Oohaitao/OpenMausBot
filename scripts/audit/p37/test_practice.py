import json
from test_daily import Daily
from practice_host import Practice
from guard import digest, iso
from access import START, KEY_ONLY
from plans import CASH


class PracticeTests(Daily):
    def test_explicit_watch(self):
        b=Practice(self.policy,START,START+3600,self.rows[:60])
        alerts=[dict(field="close",op="gte",value="1000000"),dict(field="high",op="lte",value="1")]
        row=self.step(b,"wait",information="A move",costOfActing="Noise",
                      next=dict(at=iso(START+3000),any=alerts))
        self.assertEqual(b.now,START+3000)
        self.assertEqual(b.event["kind"],"deadline")
        self.assertEqual(len(row["monitored"]),3)
        self.assertEqual([t[0] for t in b.patrols],list(range(START,START+3600,900)))
        self.assertEqual(b.cash,CASH)
        self.step(b,"pass")
        self.assertEqual(len(b.close_interval()["marks"]),60)

    def test_hit_early(self):
        b=Practice(self.policy,START,START+3600,self.rows[:60])
        row=self.step(b,"wait",information="Watch",costOfActing="Unclear",
                      next=dict(at=iso(START+3000),any=[dict(field="close",op="gte",value="1")]))
        self.assertEqual(b.now,START+120)
        self.assertEqual(b.event["kind"],"condition")
        self.assertEqual(row["monitored"],[])
        self.assertIsNone(b.position)

    def test_no_monitor_inference_for_unconditional_wait(self):
        b=Practice(self.policy,START,START+3600,self.rows[:60])
        self.step(b,"wait",information="Watch",costOfActing="Unclear",next=dict(at=iso(START+3000)))
        self.assertEqual(b.now,START+900)
        self.assertTrue(b.event["patrol"])

    def test_held_cannot_defer_patrol(self):
        b=Practice(self.policy,START+900,START+3600,self.rows[:60])
        self.step(b,"submit",plan=self.order(b))
        obj=dict(action="hold",thesis="Shape test",claim="测试",change="Not a trade",counter="Control",
                 signed=True,version=1,next=dict(at=iso(START+3000),any=[dict(field="low",op="lte",value="1")]))
        rejected=b.submit(b.event["id"],json.dumps(obj),digest(obj),{})
        self.assertIn("error",rejected)
        self.assertTrue(b.position)

    def test_original_worker_envelope(self):
        from practice_host import PracticeEngine
        from guard import load
        from check_cash import PRIVATE
        engine=PracticeEngine(self.policy)
        p=engine.open(START,START+86400)
        path=PRIVATE/"daily-1-2026-12-02-r1-d0-0"
        r=load(path/"call-1.response")["reply"]
        key=load(path/"call-1.summary")["response"]
        out=engine.handle("answer",event=p["event"]["id"],asOf=p["now"],receipt=key,text=r["text"],consulted={})
        self.assertEqual(out["result"]["decision"]["action"],"wait")
        self.assertEqual(out["result"]["receipt"],key)
        self.assertGreater(out["result"]["until"],p["now"])
