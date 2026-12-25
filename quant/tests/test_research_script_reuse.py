"""A previously executed source revision is reusable, not its old observations."""
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock
from uuid import uuid4

from services.research_artifacts import ArtifactStore, sha
from services.research_workflow_inputs import reusable_scripts, verified_script


class ResearchScriptReuseTest(TestCase):
    def test_same_verified_source_and_revision_changes(self):
        with TemporaryDirectory() as root:
            store = ArtifactStore(root)
            identifier, source_job = str(uuid4()), str(uuid4())
            code = 'result = {"observations": {"n": len(dataset["bars"])}}'
            store.directory(identifier, create=True)
            store.write(identifier, 'research.py', code.encode())
            row = {'id':identifier, 'job_id':source_job,'code_sha256':sha(code.encode()),
                   'finished_at':1,'artifact_manifest_json':{},
                   'prior_request':{'research_goal':'count','names':['ATR14'],'factor_combinations':[]},
                   'result_summary_json':{'experiment_kind':'count','status':'SUPPORTED'}}
            conn = Mock()
            conn.execute.return_value.mappings.return_value = [row]
            conn.execute.return_value.one_or_none.return_value = SimpleNamespace(**row)
            job = {'id':str(uuid4()),'account_id':1,'owner_id':2}
            request = SimpleNamespace(symbol='BTC',market_source='binance',topic_key='MULTI_FACTOR',end=100)
            index = reusable_scripts(conn,job,request,store=store)
            self.assertEqual(verified_script(conn,store,job,identifier,index),code)
            # A corrupt newer duplicate must not hide the verified older source.
            newer = str(uuid4())
            store.directory(newer,create=True)
            store.write(newer,'research.py',b'result = {}')
            conn.execute.return_value.mappings.return_value = [{**row,'id':newer,'finished_at':2},row]
            self.assertEqual([r['experiment_id'] for r in reusable_scripts(conn,job,request,store=store)],[identifier])
            conn.execute.return_value.mappings.return_value = [row]

            equity = SimpleNamespace(instrument_id='US_EQUITY/test',topic_key='ES10',end=100,names=['ATR14'],
                reference_instrument_id=None,benchmark_instrument_id=None,crypto_reference_symbol=None,crypto_reference_source=None)
            self.assertEqual(len(reusable_scripts(conn,job,equity,market_type='US_EQUITY',store=store)),1)
            self.assertIn("j.result -> 'report' -> 'experiment' -> 'dataset'",str(conn.execute.call_args.args[0]))
            store.write(identifier,'research.py',b'result = {}')
            self.assertEqual(reusable_scripts(conn,job,request,store=store),[])
            with self.assertRaisesRegex(ValueError,'PYTHON_REUSE_CODE_HASH_MISMATCH'):
                verified_script(conn,store,job,identifier,index)
