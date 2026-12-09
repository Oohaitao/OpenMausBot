from unittest import TestCase
from unittest.mock import Mock, patch
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from uuid import uuid4

from services.research_artifacts import ArtifactStore, sha
from services.research_workflow_inputs import research_capability, selected_capability, verified_script, reusable_scripts
from services.research_request import ResearchRequest
from services.research_workflow_contract import ResearchPlan
from services.research_python_workflow import run_python_workflow

class ResearchCapabilityTest(TestCase):
    def test_version_select_accepts_new_window_not_changed_method(self):
        req=ResearchRequest(account_id=1,start=60,end=120,research_mode='AI_PYTHON',
            factor_combinations=[{'period':'3m','factors':['A']}])
        dataset={'schema_version':'alpha_research_dataset_v2','data_hash':'one'}
        config={'factor_definitions':{'A':{'name':'A'}},'trader_risk_constraints':{}}
        plan={'thesis':'fixed method'}
        capability=research_capability(req,config,dataset,'CRYPTO',plan)
        identifier=str(uuid4())
        row={'experiment_id':identifier,'capability':capability}
        current=req.model_copy(update={'start':120,'end':180,'capability_experiment_id':identifier})
        self.assertEqual(selected_capability(current,config,{**dataset,'data_hash':'two'},[row],'CRYPTO'),{**row,'selection_mode':'EXPLICIT_VERSION'})
        self.assertNotIn('capability_experiment_id',req.model_dump())
        for changes in ({'research_goal':'different'},{'matching_timeframe':'1h'}):
            with self.assertRaisesRegex(ValueError,'RESEARCH_CAPABILITY_INPUT_MISMATCH'):
                selected_capability(current.model_copy(update=changes),config,dataset,[row],'CRYPTO')
        with self.assertRaisesRegex(ValueError,'RESEARCH_CAPABILITY_INPUT_MISMATCH'):
            selected_capability(current,{'factor_definitions':{'A':{'name':'changed'}}},dataset,[row],'CRYPTO')
        with self.assertRaisesRegex(ValueError,'RESEARCH_CAPABILITY_INPUT_MISMATCH'):
            selected_capability(current,config,dataset,[{'experiment_id':identifier}],'CRYPTO')

    def test_autonomous_repeat_uses_only_unique_exact_supported_capability(self):
        req=ResearchRequest(account_id=1,start=60,end=120,research_mode='AI_PYTHON',
            factor_combinations=[{'period':'3m','factors':['A']}])
        data={'schema_version':'alpha_research_dataset_v2'}
        row={'experiment_id':str(uuid4()),'source_status':'SUPPORTED','platform_replayed':True,
             'capability':research_capability(req,{},data,'CRYPTO',{'thesis':'fixed'})}
        self.assertIsNone(selected_capability(req,{},data,[row],'CRYPTO'))
        self.assertEqual(selected_capability(req,{},data,[row],'CRYPTO',autonomous=True),
                         {**row,'selection_mode':'AUTONOMOUS_EXACT_MATCH'})
        unrelated = {**row,'experiment_id':str(uuid4()),'capability':{**row['capability'],'input_signature':'different'}}
        self.assertEqual(selected_capability(req,{},data,[unrelated,row],'CRYPTO',autonomous=True),
                         {**row,'selection_mode':'AUTONOMOUS_EXACT_MATCH'})
        for rows in ([],[row,{**row,'experiment_id':str(uuid4())}],[{**row,'unresolved_source_failure':{'error_code':'PYTHON_INVALID_RESULT'}}],[{**row,'source_status':'INCONCLUSIVE'}],
                     [{**row,'platform_replayed':False}]):
            self.assertIsNone(selected_capability(req,{},data,rows,'CRYPTO',autonomous=True))
        self.assertIsNone(selected_capability(req.model_copy(update={'research_goal':'different'}),{},data,[row],'CRYPTO',autonomous=True))

    def test_pinned_crypto_branch_dispatches_experiment_before_model_turn(self):
        plan=ResearchPlan(thesis='fixed',novelty_vs_prior='none',training_evidence_required=['observations'],
            experiment_intent='repeat',next_step='PYTHON_EXPERIMENT',stop_if='done').model_dump()
        identifier=str(uuid4())
        job={'result':{'dataset':{'dataset_id':str(uuid4())},'usage':{'calls':0}}}
        class Journal:
            def __init__(self,job):
                self.result=job['result']; self.workflow={'phase':'PLAN','context':{}}
            def save(self,event,output,phase=None,workflow=None,**kwargs):
                self.workflow.update(workflow or {})
                self.workflow['phase']=phase
                self.result['last_event']=event
        context={'selected_capability':{'experiment_id':identifier,'code_hash':'version','capability':{'plan':plan}},
                 'script_selection_contract':5}
        def execute(connection,store,journal,config,dataset,context):
            self.assertEqual(journal.result['last_event'],'CAPABILITY_REUSE')
            self.assertEqual(journal.workflow['answer']['reuse_experiment_id'],identifier)
            journal.workflow['phase']='COMPLETE'
        budget={'effective_budget':{'python_enabled':True,'python_timeout_seconds':5,'max_runtime_seconds':10}}
        with TemporaryDirectory() as root, patch('services.research_python_workflow.ArtifactStore',return_value=ArtifactStore(root)), \
                patch('services.research_python_workflow.WorkflowJournal',Journal), \
                patch('services.research_python_workflow.read_frozen_replay',return_value=()), \
                patch('services.research_python_workflow.load_context',return_value=context), \
                patch('services.research_python_workflow._experiment',side_effect=execute) as dispatched, \
                patch('services.research_python_workflow.model_turn',side_effect=AssertionError('unexpected model')):
            self.assertEqual(run_python_workflow(Mock(),None,budget,job),([],None))
            dispatched.assert_called_once()
