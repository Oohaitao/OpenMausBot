from unittest import TestCase
from services.quant_memory import research_memory_layer

class ResearchMemoryLayerTest(TestCase):
    def test_training_or_reflection_not_promoted_to_independent_knowledge(self):
        self.assertEqual(research_memory_layer({'verification_status':'PROVISIONAL'}),'MEDIUM_TERM')
        self.assertEqual(research_memory_layer({'verification_status':'SUPPORTED'}),'MEDIUM_TERM')
        self.assertEqual(research_memory_layer({'evaluation_state':'SUPPORTED','verification_status':'SUPPORTED'}),'LONG_TERM')
