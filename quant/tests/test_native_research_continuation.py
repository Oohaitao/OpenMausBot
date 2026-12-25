from unittest import TestCase
from unittest.mock import patch
from services.research_python_workflow import native_research_input
from services.professional_quant import research_service_headers


class NativeResearchContinuationTest(TestCase):
    def test_source_only_reused_for_actual_code_failure(self):
        manifest = {'dataset_id':'frozen','data_hash':'hash','training_cutoff':100}
        job = {'account_id':11}
        selection = {'cli_difficulty':'medium'}
        previous = {'state':'FAILED','error_code':'PYTHON_INVALID_RESULT','code_hash':'old',
                    'source_execution':{'task_id':'source-task','execution_plan':{'level':'L2'}}}
        result = native_research_input(manifest,job,selection,[previous])
        self.assertEqual(result['difficulty'],'medium')
        self.assertEqual(result['previous_task_id'],'source-task')
        self.assertEqual(result['previous_code_hash'],'old')
        self.assertEqual(native_research_input(manifest,job,selection,[previous],escalation=True)['repair_failure'],'PYTHON_INVALID_RESULT')
        previous['error_code']='PYTHON_PROCESS_FAILED'
        self.assertNotIn('repair_failure',native_research_input(manifest,job,selection,[previous],escalation=True))
        previous['error_code']='PYTHON_RUNTIME_UNAVAILABLE'
        self.assertNotIn('previous_task_id',native_research_input(manifest,job,selection,[previous]))

    def test_internal_credential_never_forwarded_to_remote_endpoint(self):
        with patch.dict('os.environ',{'QUANT_ENGINE_TOKEN':'synthetic-only'}):
            self.assertEqual(research_service_headers('http://127.0.0.1:8800/hooks'),{'X-Quant-Research-Token':'synthetic-only'})
            self.assertEqual(research_service_headers('https://example.com/hooks'),{})
            self.assertEqual(research_service_headers('http://192.0.2.1:8800/hooks'),{})

    def test_terminal_failure_usage_not_lost_or_falsely_reported_as_actual(self):
        from services.professional_quant import native_research_receipt, ResearchTerminalFailure
        payload={'task_id':'task','thread':'thread','selected_model':'chosen','actual_model':None,
                 'state':'failed','error':'professional_execution_failed','research_input':{},'execution_plan':{},
                 'usage':{'input_tokens':20,'output_tokens':4},'usage_scope':'provider_reported'}
        with self.assertRaises(ResearchTerminalFailure) as caught:
            native_research_receipt(payload)
        self.assertEqual(caught.exception.receipt['charged_tokens'],24)
        self.assertEqual(caught.exception.receipt['usage_accounting'],'PROVIDER_REPORTED')
        payload.update(usage=None,budget={'estimated_input_tokens':50,'output_reserve_tokens':100})
        with self.assertRaises(ResearchTerminalFailure) as caught:
            native_research_receipt(payload)
        self.assertEqual(caught.exception.receipt['charged_tokens'],150)
        self.assertEqual(caught.exception.receipt['usage_accounting'],'RESERVATION_ESTIMATE')
        payload.update(state='completed',usage={'input_tokens':0,'output_tokens':0})
        self.assertEqual(native_research_receipt(payload)['charged_tokens'],0)

    def test_structured_research_failure_preserves_provider_usage(self):
        from services.professional_quant import research_terminal_receipt, ResearchTerminalFailure
        payload={'task_id':'plan','thread':'thread','selected_model':'chosen','actual_model':'chosen',
                 'state':'failed','error':'professional_native_execution_failed',
                 'usage':{'input_tokens':20000,'output_tokens':1000},'usage_scope':'provider_reported'}
        with self.assertRaises(ResearchTerminalFailure) as caught:
            research_terminal_receipt(payload)
        self.assertEqual(caught.exception.receipt['charged_tokens'],21000)
        self.assertEqual(caught.exception.receipt['usage_accounting'],'PROVIDER_REPORTED')
        self.assertNotIn('research_input',caught.exception.receipt)
        payload.update(state='completed',usage={'input_tokens':0,'output_tokens':0})
        self.assertEqual(research_terminal_receipt(payload)['charged_tokens'],0)
