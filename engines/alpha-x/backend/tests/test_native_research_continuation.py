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
        previous['error_code']='PYTHON_RUNTIME_UNAVAILABLE'
        self.assertNotIn('previous_task_id',native_research_input(manifest,job,selection,[previous]))

    def test_internal_credential_never_forwarded_to_remote_endpoint(self):
        with patch.dict('os.environ',{'QUANT_ENGINE_TOKEN':'synthetic-only'}):
            self.assertEqual(research_service_headers('http://127.0.0.1:8800/hooks'),{'X-Quant-Research-Token':'synthetic-only'})
            self.assertEqual(research_service_headers('https://example.com/hooks'),{})
            self.assertEqual(research_service_headers('http://192.0.2.1:8800/hooks'),{})
