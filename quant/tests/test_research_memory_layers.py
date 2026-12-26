from unittest import TestCase
from services.quant_memory import research_memory_layer

class ResearchMemoryLayerTest(TestCase):
    def test_rejection_blocks_stale_and_unconfirmed_support_in_its_own_scope(self):
        from services.quant_memory import current_findings
        class Row(dict):
            __getattr__ = dict.__getitem__
        def example(at, outcome, source='one', proven=False):
            return Row(account_id=1, market_source=source, symbol='BTC', created_at=at,
                       payload={'strategy_hash':'v', 'outcome':outcome,'windows':{'oos':[10*at,10*at+9]}}, verification_status='SUPPORTED',
                       evaluation_state='SUPPORTED', evaluation_report={'out_of_sample':proven,
                           'validation_independence':{'independent':proven,'selection_consumed':False}})
        old = example(1,'SUPPORTED',proven=True)
        other = example(1,'SUPPORTED','two')
        rejection = example(2,'REJECTED')
        new = example(3,'SUPPORTED')
        confirmed = example(4,'SUPPORTED',proven=True)
        delayed = example(1,'SUPPORTED',proven=True)
        delayed['created_at'] = 9
        self.assertEqual(current_findings([rejection, delayed]),[rejection])
        self.assertEqual(current_findings([old,other]),[old,other])
        self.assertEqual(current_findings([old,other,rejection,new,confirmed]),[other,rejection,confirmed])

    def test_training_or_reflection_not_promoted_to_independent_knowledge(self):
        self.assertEqual(research_memory_layer({'verification_status':'PROVISIONAL'}),'MEDIUM_TERM')
        self.assertEqual(research_memory_layer({'verification_status':'SUPPORTED'}),'MEDIUM_TERM')
        self.assertEqual(research_memory_layer({'evaluation_state':'SUPPORTED','verification_status':'SUPPORTED'}),'MEDIUM_TERM')
        self.assertEqual(research_memory_layer({'evaluation_state':'SUPPORTED','verification_status':'SUPPORTED',
            'evaluation_report':{'out_of_sample':True,'validation_independence':{'independent':True,'selection_consumed':False}}}),'LONG_TERM')

    def test_holdout_proof_and_distant_references_require_independent_windows(self):
        from services.quant_memory import equity_holdout_memory_proof, research_memory_layers
        from types import SimpleNamespace
        class Row(dict):
            __getattr__ = dict.__getitem__
        rows=[]
        for i,window in enumerate(([100,200],[150,250],[200,300])):
            reservation={'holdout_id':str(i),'training_dataset_hash':'train','validation_plan_hash':'plan',
                         'reserved_at':90,'training_cutoff':80,'definition_hash':'strategy'}
            report={'state':'REPLAYED','qualified':True,'out_of_sample':True,'instrument_id':'instrument',
                'validation_independence':{'independent':True,'selection_consumed':False},'holdout':reservation,
                'windows':{'oos':window},'strategy_hash':'strategy','dataset_hash':str(i),'cost_model_hash':'cost'}
            result={'operation':'EQUITY_HOLDOUT','report':report,'holdout':reservation}
            request={'start':window[0],'end':window[1],'instrument_id':'instrument'}
            proof=equity_holdout_memory_proof(result,request)
            self.assertIsNotNone(proof)
            rows.append(Row(id=str(i),payload=proof,verification_status='SUPPORTED',research_result=result,
                            research_request=request,evidence_ref='research:'+str(i),content_hash=str(i),gbrain_id=None))
        items=[{'memory_id':'0','memory_layer':'LONG_TERM'}]
        self.assertEqual(len(research_memory_layers(items,rows[:2])['distant_term']),0)
        distant=research_memory_layers(items,rows)['distant_term']
        self.assertEqual(len(distant),1)
        self.assertEqual([r['window'] for r in distant[0]['evidence_refs']],[[100,200],[200,300]])
        self.assertFalse(distant[0]['profitability_claim'])
        rows[0]['research_result']['report']['qualified']=False
        self.assertIsNone(equity_holdout_memory_proof(rows[0].research_result,rows[0].research_request))

    def test_remote_rank_requires_exact_visible_entity_and_source(self):
        from services.memory_epoch import MEMORY_SINCE
        from services.quant_memory import recall_linked_evidence
        from unittest.mock import patch
        from types import SimpleNamespace
        rows=[SimpleNamespace(entity='old',gbrain_id='0',created_at=MEMORY_SINCE-1),
              SimpleNamespace(entity='one',gbrain_id='1',created_at=MEMORY_SINCE),
              SimpleNamespace(entity='two',gbrain_id='2',created_at=MEMORY_SINCE)]
        def recall(name,args):
            if args['entity']=='one':
                return {'facts':[{'id':1,'entity_slug':'wrong','source_id':'default'},
                    {'id':1,'entity_slug':'one','source_id':'other'}]}
            return {'facts':[{'id':2,'entity_slug':'two','source_id':'default'}]}
        with patch('services.quant_memory.call_memory_tool',side_effect=recall) as call:
            self.assertEqual(recall_linked_evidence(rows,'question'),({'2':0},'AVAILABLE','NO_PRIVATE_MATCH_OBSERVED'))
            self.assertEqual(call.call_count,2)
        with patch('services.quant_memory.call_memory_tool',return_value={'facts':[
                {'id':1,'entity_slug':'one','source_id':'default','visibility':'private'}]}):
            self.assertEqual(recall_linked_evidence(rows,'question'),({'1':0},'AVAILABLE','PRIVATE_MATCHED'))
        with patch('services.quant_memory.call_memory_tool',return_value={'facts':[]}):
            self.assertEqual(recall_linked_evidence(rows,'question'),({},'NO_VISIBLE_MATCHES','NO_PRIVATE_MATCH_OBSERVED'))
        with patch('services.quant_memory.call_memory_tool') as call:
            self.assertEqual(recall_linked_evidence([SimpleNamespace(entity='one',gbrain_id=None,created_at=MEMORY_SINCE)],'question'),({},'LOCAL_PROOF_ONLY','NOT_QUERIED'))
            call.assert_not_called()


    def test_recovery_reuses_publisher_for_recent_completed_results(self):
        from datetime import datetime, timezone
        from unittest.mock import MagicMock, patch
        from services.quant_memory import recover_research_memory
        now = 1796756000
        def row(job, age, market="CRYPTO"):
            return {"id": job, "owner_id": 1, "account_id": 2, "market_type": market,
                    "finished_at": datetime.fromtimestamp(now-age, timezone.utc).isoformat()}
        engine = MagicMock()
        connection = engine.connect.return_value.__enter__.return_value
        connection.execute.return_value.mappings.return_value.all.return_value = [
            row("expired", 2592001), row("future", -1), row("recent", 60, "US_EQUITY")]
        with patch.dict("os.environ", {"ADAPTIVE_MEMORY_ENABLED": "true"}), \
             patch("services.quant_memory.time.time", return_value=now), \
             patch("services.quant_memory.read_engine", return_value=engine), \
             patch("services.quant_memory.publish_research_memory", return_value={"status": "QUEUED"}) as publish:
            self.assertTrue(recover_research_memory())
            publish.assert_called_once_with(1, 2, "recent", market_type="US_EQUITY")
        query = str(connection.execute.call_args.args[0])
        self.assertIn("j.state='COMPLETED'", query)
        self.assertIn("NOT EXISTS", query)
        self.assertIn("m.evidence_ref='research:'||j.id", query)

    def test_history_layer_tracks_original_validation_and_revocation(self):
        from datetime import datetime, timezone
        from services.memory_epoch import MEMORY_SINCE
        from services.quant_memory import history_memory_classification
        from services.evidence_hash import digest
        class Row(dict):
            __getattr__ = dict.__getitem__
        base = MEMORY_SINCE
        pre_reset_payload = {'finding':'Historical validation record', 'strategy_hash':'strategy',
                             'dataset_hash':'data', 'cost_model_hash':'cost', 'windows':{'rolling_replay':[100,200]}}
        pre_reset = Row(payload=pre_reset_payload,content_hash=digest(pre_reset_payload),memory_type='strategy_research_finding',
                        created_at=210,verified_at=210,revoked_at=None,expires_at=None,
                        research_state=None,evaluation_state='SUPPORTED',
                        evaluation_created='1970-01-01T00:03:30+00:00',verification_status='SUPPORTED',
                        strategy_hash='strategy',dataset_hash='data',cost_model_hash='cost',
                        evaluation_report={'out_of_sample':False,'validation_independence':{'independent':False,'selection_consumed':True}},
                        evidence_ref='evaluation:example')
        self.assertEqual(history_memory_classification(pre_reset,300),(None,'BEFORE_MEMORY_RESET'))
        payload = {'finding':'Historical validation record', 'strategy_hash':'strategy',
                   'dataset_hash':'data', 'cost_model_hash':'cost', 'windows':{'rolling_replay':[base+100,base+200]}}
        row=Row(payload=payload,content_hash=digest(payload),memory_type='strategy_research_finding',
                created_at=base+210,verified_at=base+210,revoked_at=None,expires_at=None,
                research_state=None,evaluation_state='SUPPORTED',
                evaluation_created=datetime.fromtimestamp(base+210,timezone.utc).isoformat(),verification_status='SUPPORTED',
                strategy_hash='strategy',dataset_hash='data',cost_model_hash='cost',
                evaluation_report={'out_of_sample':False,'validation_independence':{'independent':False,'selection_consumed':True}},
                evidence_ref='evaluation:example')
        self.assertEqual(history_memory_classification(row,base+300),('MEDIUM_TERM','CURRENT'))
        row['evaluation_report']={'out_of_sample':True,'validation_independence':{'independent':True,'selection_consumed':False}}
        self.assertEqual(history_memory_classification(row,base+300),('LONG_TERM','CURRENT'))
        row['revoked_at']=base+250
        self.assertEqual(history_memory_classification(row,base+300),(None,'REVOKED'))
        row['revoked_at']=None
        row['evaluation_state']='REJECTED'
        self.assertEqual(history_memory_classification(row,base+300),(None,'EVIDENCE_UNCONFIRMED'))


    def test_distant_term_groups_by_capability_id_and_anchor_page(self):
        from services.quant_memory import research_memory_layers, _remember_fact, _ANCHORED_ENTITIES
        from unittest.mock import patch
        class Row(dict):
            __getattr__ = dict.__getitem__
        rows = []
        for idx, win in enumerate(([100, 200], [200, 300])):
            rows.append(Row(
                id=f'm{idx}', evidence_ref=f'evaluation:e{idx}', content_hash=f'h{idx}', gbrain_id=str(500 + idx),
                verification_status='SUPPORTED', evaluation_state='SUPPORTED',
                evaluation_report={'out_of_sample': True, 'validation_independence': {'independent': True, 'selection_consumed': False}},
                payload={'windows': {'oos': win}, 'capability_refs': [{'capability_id': 'cap_demo123'}]},
            ))
        res = research_memory_layers([{'memory_id': 'm0', 'memory_layer': 'LONG_TERM'}], rows)
        self.assertEqual(len(res['distant_term']), 1)
        self.assertEqual(res['distant_term'][0]['capability_id'], 'cap_demo123')
        self.assertFalse(res['distant_term'][0]['profitability_claim'])
        # Anchor page helper runs before remember
        _ANCHORED_ENTITIES.discard('test-anchor-entity')
        calls = []
        def fake_call(name, args):
            calls.append(name)
            if name == 'get_page':
                from services.gbrain_client import MemoryUnavailable
                raise MemoryUnavailable('GBRAIN_NOT_FOUND')
            if name == 'put_page':
                return {'slug': args['slug'], 'state': 'committed'}
            return {'id': 999, 'source_id': 'default', 'state': 'committed', 'status': 'inserted'}
        with patch('services.quant_memory.call_memory_tool', side_effect=fake_call):
            receipt = _remember_fact('test-anchor-entity', 'k1', {'a': 1}, 'research:j1')
        self.assertEqual(calls, ['get_page', 'put_page', 'remember'])
        self.assertEqual(receipt['memory_id'], '999')
        _ANCHORED_ENTITIES.discard('test-anchor-entity')
