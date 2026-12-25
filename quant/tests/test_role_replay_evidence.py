from unittest import TestCase

from services.research_role_replay import expand_legacy_pool, memory_exposure
from services.evidence_hash import digest


class ReplayEvidenceTest(TestCase):
    def test_exposure_is_distinct_from_availability_or_adoption(self):
        self.assertEqual(memory_exposure({'memory_count':1})['MEDIUM_TERM']['shown'], 0)
        step = {'shown': {'one':'MEDIUM_TERM', 'two':'MEDIUM_TERM'},
                'usage': [{'memory_id':'one', 'use':'rejected'}]}
        result = memory_exposure({'recall': {'select':step, 'decide':step}})
        self.assertEqual(result['MEDIUM_TERM'], {'shown':2, 'rejected':1, 'adopted':0, 'cited':0})

    def test_nested_factor_groups_are_part_of_the_original_digest(self):
        factors = {'columns':['name','value'], 'data':[['first',0],['next',None]]}
        raw = {'total_count':1, 'candidates':[{'factor_evidence':{'factors':factors}}]}
        plain = [{'name':'first','value':0},{'name':'next','value':None}]
        raw['pool_hash'] = digest({'total_count':1, 'candidates':[{'factor_evidence':{'factors':plain}}]})
        self.assertEqual(expand_legacy_pool(raw)['candidates'][0]['factor_evidence']['factors'],plain)
        factors['columns'] = ['name','name']
        with self.assertRaisesRegex(ValueError,'REPLAY_LEGACY_POOL_INVALID'):
            expand_legacy_pool(raw)

    def test_remove_layer_also_removes_its_alias_and_synthesis(self):
        from services.research_role_replay import memory_variant
        items = [{'memory_layer':'LONG_TERM','memory_id':'one','evidence_ref':'source'},
                 {'memory_layer':'MEDIUM_TERM','memory_id':'two','evidence_ref':'source'},
                 {'memory_layer':'DISTANT_TERM','memory_id':'three','evidence_refs':[{'memory_id':'one'}]},
                 {'memory_layer':'SHORT_TERM','memory_id':'four'}]
        kept, refs = memory_variant(items, ['source','one','two','three','market'], use_memory=True, exclude_layer='LONG_TERM')
        self.assertEqual(kept, items[-1:])
        self.assertEqual(refs, ['market'])
        self.assertEqual(memory_variant(items, ['one','market'], use_memory=False, exclude_layer=None), ([], ['market']))

    def test_decode_only_the_original_column_order_and_hash(self):
        table = {'columns':['version','active'], 'data':[['old', False]]}
        raw = {'candidates':table, 'total_count':1, 'comparison_identity':'separate',
               'pool_hash':digest({'candidates':[{'version':'old','active':False}], 'total_count':1})}
        self.assertEqual(expand_legacy_pool(raw)['candidates'], [{'version':'old','active':False}])
        self.assertIs(raw['candidates'], table)
        with self.assertRaisesRegex(ValueError, 'REPLAY_SNAPSHOT_CHANGED'):
            expand_legacy_pool({**raw, 'pool_hash':'rewritten'})
        for columns, data in [(['version','version'], [['a','b']]), (['a','b'], [['a']]), (['a'],[['a','b']])]:
            with self.assertRaisesRegex(ValueError, 'REPLAY_LEGACY_POOL_INVALID'):
                expand_legacy_pool({**raw, 'candidates':{'columns':columns, 'data':data}})
