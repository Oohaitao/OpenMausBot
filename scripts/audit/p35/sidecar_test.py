import unittest
from counter import judge,unpack,mask,rows
from flow_read import stamp, get_clickhouse_client,bands
from flow_score import study
from reserve_score import ledger


class Comparison(unittest.TestCase):
    def test_sign_counts_adverse_and_favorable_without_picking_winners(self):
        self.assertEqual(judge([-2,1,1]),"mixed")
        self.assertEqual(judge([-2,-1,-1]),"negative")
        self.assertEqual(judge([2,1,1]),"positive")
        self.assertEqual(judge([0,0,0]),"flat")
        self.assertEqual(judge([None,2,1]),"incomplete")
        self.assertEqual(mask([0,0,0,0,0,0,0,1,[1],0,[48,2],[49,2],30,-4,-2]),"both")
        self.assertEqual(mask([0,0,0,0,0,0,0,1,[1],0,[48,-2],[49,2],30,-4,-2]),"pooled")
        self.assertEqual(mask([0,0,0,0,0,0,0,None,None,0,[0,None],[0,None],0,None,0]),"none")

    def test_only_existing_development_data_chosen(self):
        db=get_clickhouse_client()
        s=stamp("2026-12-23T16:30Z")
        f=bands(db,s,0)
        alternatives=list(rows(f))
        self.assertEqual(len(alternatives),8)
        for _,ticket,_ in alternatives:
            tape=study(db,s,0,{**ticket,"life":min(20,ticket["life"])},"W01",f,dev=True)
            a=unpack(ledger(tape,None))
            self.assertNotEqual(a["sign"],"incomplete")
            self.assertEqual(len(a["net"]),3)
            self.assertEqual(ticket["lots"],2)
