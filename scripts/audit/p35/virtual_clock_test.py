"""Exposed, real BTC event streams. Programmed branches only, never lead choices."""
from decimal import Decimal as D
from unittest import TestCase
from feed import bounds, get_clickhouse_client
from investment.scenario import Directive, Market, Withdraw
from virtual_clock import Episode, replay_steps


def order(lots,limit,stop,take,trigger=None,life=3):
    return dict(lots=lots,limit=limit,stop=stop,take=take,trigger=trigger,life=life)


def next_at(offset):
    return dict(atMinute=offset)


class VirtualClock(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db=get_clickhouse_client()

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_no_answers_or_second_request_before_fresh_confirmation(self):
        case=Episode(self.db,"W03")
        first=case.prompt()
        self.assertEqual(first["market"]["at"],bounds("W03",0)[-1])
        self.assertEqual(first["state"]["holding"],"flat")
        gate=dict(source="close",period=900,direction="below",price=49562.2,
                  factors=[dict(metric="volume_ratio",operator="gt",threshold=1,window=20),
                           dict(metric="taker_buy_ratio",operator="lt",threshold=.45,window=1)])
        watch=dict(kind="watch",review=dict(on=gate))
        case.submit(first["key"],watch)
        second=case.prompt()
        self.assertNotEqual(first["key"],second["key"])
        self.assertEqual(second["market"]["at"],bounds("W03",1)[-1])
        self.assertEqual(second["wake"]["observed"],bounds("W03",1)[1])
        self.assertLessEqual(second["wake"]["visible"],second["market"]["at"])
        self.assertEqual(second["state"]["holding"],"flat")
        self.assertEqual(second["prior"][-1]["decision"]["review"]["on"]["price"],"49562.2")
        with self.assertRaises(ValueError):
            case.submit(first["key"],watch)
        case.submit(second["key"],dict(kind="finish"))
        self.assertIsNone(case.prompt())
        self.assertTrue(all(r["pnl"]=="0" and not r["orders"] for r in case.result()["scenarios"].values()))
        with self.assertRaises(ValueError):
            case.submit(second["key"],dict(kind="finish"))
        self.assertEqual(replay_steps(self.db,"W03",case.records).result(),case.result())

    def test_market_clock_never_makes_a_watch_or_a_late_limit_an_entry(self):
        case=Episode(self.db,"W03")
        gate=dict(source="close",period=900,direction="below",price=49562.2,
                  factors=[dict(metric="volume_ratio",operator="gt",threshold=1,window=20)])
        case.submit(case.prompt()["key"],dict(kind="commit",order=order(-5,49500,49800,48700,gate,33)))
        self.assertIsNone(case.prompt())
        events=[e for e in case.tape().events if isinstance(e,Market)]
        self.assertEqual(events[0].observed,bounds("W03",1)[1])
        for r in case.result()["scenarios"].values():
            self.assertTrue(any(x["reason"]=="triggered" for x in r["transitions"]))
            self.assertFalse(r["orders"])

    def test_expiration_has_no_model_call_and_withdrawal_keeps_the_version(self):
        for cancel in [False,True]:
            case=Episode(self.db,"W01")
            gate=dict(source="ask",direction="above",price="48500")
            request=dict(kind="commit",order=order(5,48550,46200,49100,gate,21))
            if cancel:
                request["review"]=next_at(6)
            case.submit(case.prompt()["key"],request)
            if cancel:
                self.assertEqual(case.prompt()["state"]["state"],"prepared")
                case.submit(case.prompt()["key"],dict(kind="cancel"))
                self.assertEqual([e.version for e in case.tape().events if isinstance(e,Withdraw)],[1])
            self.assertEqual(len(case.records),1+int(cancel))
            self.assertIsNone(case.prompt())
            for r in case.result()["scenarios"].values():
                self.assertEqual(r["transitions"][-1]["reason"],"invalidate" if cancel else "plan_expired")
                self.assertFalse(r["fills"])

    def test_replacement_with_fresh_terms_can_only_execute_once(self):
        case=Episode(self.db,"W01")
        first=order(5,48550,46200,49100,dict(source="ask",direction="above",price="48500"),21)
        case.submit(case.prompt()["key"],dict(kind="commit",order=first,review=next_at(6)))
        case.submit(case.prompt()["key"],dict(kind="replace",order=order(5,47200,46600,47900)))
        self.assertEqual([e.plan.version for e in case.tape().events if isinstance(e,Directive)],[1,2])
        for r in case.result()["scenarios"].values():
            self.assertEqual(len(r["orders"]),2)
            self.assertTrue(r["orders"][-1]["reduce"])
            self.assertEqual(r["fills"][-1]["effect"],"time")
            self.assertTrue(D(r["fees"])>0)
            self.assertEqual(D(r["exposure"]),0)

    def test_only_current_position_reaches_follow_up_settlement_is_charged_once(self):
        case=Episode(self.db,"W06")
        case.submit(case.prompt()["key"],dict(kind="commit",order=order(16,49150,48800,49600),
                                              review=dict(onPosition=True)))
        p=case.prompt()
        self.assertEqual(p["wake"]["kind"],"position")
        self.assertEqual(p["state"]["holding"],"open")
        self.assertEqual(p["state"]["position"],p["state"]["protected"])
        self.assertEqual(p["state"]["funding"],"0")
        self.assertLess(p["market"]["at"],bounds("W06",2)[1])
        with self.assertRaises(ValueError):
            case.submit(p["key"],dict(kind="manage",order=order(20,49150,48700,49600)))
        case.submit(p["key"],dict(kind="manage",order=order(20,49150,48850,49600)))
        for r in case.result()["scenarios"].values():
            self.assertEqual(len(r["settlements"]),1)
            self.assertGreater(D(r["funding"]),0)
            self.assertEqual([f["effect"] for f in r["fills"]],["open","increase","time"])
            self.assertFalse(r["unresolved"])

    def test_budget_wrong_source_clock_injection_and_future_results_blocked(self):
        c=Episode(self.db,"W01")
        key=c.prompt()["key"]
        with self.assertRaises(ValueError):
            c.result()
        for x in [dict(kind="cancel"),dict(kind="commit",order=order(500,47100,46700,47500)),
                  dict(kind="commit",order=order(5,47100,46700,47500),grant=2),
                  dict(kind="commit",order=order(5,47100,46700,47500,dict(source="bid",direction="above",price=47000),9)),
                  dict(kind="watch",review=next_at(0)),dict(kind="watch",review=next_at(45)),
                  dict(kind="watch",review={"atMinute":3,"onPosition":True})]:
            with self.assertRaises(ValueError):
                c.submit(key,x)
        self.assertFalse(c.records)
        with self.assertRaises(ValueError):
            Episode(self.db,"prospect-1")

    def test_state_exposes_pending_size_and_previous_actions_cannot_be_rewritten(self):
        c=Episode(self.db,"W01")
        limit=order(5,48550,46200,49100,dict(source="ask",direction="above",price="48500"),21)
        c.submit(c.prompt()["key"],dict(kind="commit",order=limit,review=next_at(6)))
        packet=c.prompt()
        self.assertEqual(packet["state"].get("planned"),"0.005")
        self.assertEqual(packet["state"]["position"],"0")
        packet["prior"].clear()
        self.assertEqual(len(c.prompt()["prior"]),1)
        c.submit(packet["key"],dict(kind="cancel"))
        old=c.records
        old[0]["decision"]["order"]["limit"]="48540"
        with self.assertRaises(ValueError):
            replay_steps(self.db,"W01",old)
        self.assertEqual(c.records[0]["decision"]["order"]["limit"],"48550")

    def test_missing_live_quotes_do_not_become_known_profit(self):
        case=Episode(self.db,"W10")
        case.submit(case.prompt()["key"],dict(kind="commit",order=order(4,48600,47700,49600)))
        for r in case.result()["scenarios"].values():
            self.assertEqual(r["unresolved"],["missing_held_quote"])
            self.assertIsNone(r["pnl"])

    def test_real_quote_crossing_and_stop_gap_use_executable_side(self):
        c=Episode(self.db,"W11")
        c.submit(c.prompt()["key"],dict(kind="commit",order=order(-19,48600,49200,48000)))
        actual=c.result()["scenarios"]["base"]
        self.assertEqual(actual["fills"][-1]["effect"],"stop")
        self.assertEqual(actual["fills"][-1]["price"],"49470.7")
        self.assertEqual(D(actual["pnl"]),D("-12.6077065"))
        c=Episode(self.db,"W03")
        trigger=dict(source="bid",direction="below",price=49562.2)
        c.submit(c.prompt()["key"],dict(kind="commit",order=order(-20,49200,49786,48900,trigger,30)))
        actual=c.result()["scenarios"]["base"]
        self.assertEqual(actual["fills"][-1]["effect"],"take")
        self.assertEqual(actual["fills"][-1]["price"],"48878.4")
        self.assertEqual(D(actual["pnl"]),D("7.929976"))

    def test_clock_drops_no_eligible_quote_at_a_three_minute_boundary(self):
        from virtual_clock import arrivals_between
        from prospect_read import market_quotes
        _,anchor,begin=bounds("W01",0)
        qs=market_quotes(self.db,begin,begin+180,begin+240)
        # Split a real observation and its later receipt across two consecutive virtual reads.
        row=next(q for q in qs if q.observed_ms<q.visible_ms)
        cutoff=row.visible_ms-1
        self.assertFalse(any(q==row for q in arrivals_between(self.db,begin*1000,cutoff)))
        self.assertEqual([q for q in arrivals_between(self.db,cutoff,(anchor+240)*1000) if q==row],[row])

    def test_paired_tapes_are_reproducible_and_do_not_substitute_for_an_autonomous_choice(self):
        from clock_check import run
        output=run(self.db)
        self.assertEqual(output["inferenceRequests"],0)
        self.assertEqual(output["paths"],30)
        self.assertGreater(output["nautilus"]["matched"],0)
        self.assertGreater(output["nautilus"]["residualsCancelled"],0)
        self.assertEqual(output["cases"]["W10-gap"]["base"]["unresolved"],["missing_held_quote"])
        self.assertEqual(output["cases"]["W03-research"]["base"]["orders"],0)
        self.assertEqual(output["cases"]["W03-research"]["wakes"],["initial","condition"])
        self.assertEqual(output["cases"]["W03-filter"]["base"]["trigger"],1798136104)
