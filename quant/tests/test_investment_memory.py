"""Isolated GBrain protocol checks. No connection to the real store or a trading account."""
import json
import unittest
from unittest.mock import patch
from investment import memory


class PrivateMemory(unittest.TestCase):
    def test_layer_and_pool_are_verified_on_the_return_path(self):
        epoch = memory.MEMORY_SINCE
        evidence = dict(domain="account", layer="DISTANT_TERM", sources=["a", "b"], parents=["a", "b"],
                        work="work", method="sign-v1", product="BTC", market="CRYPTO", window=[1, 2],
                        interval=900, costs={"adverseBps": [3, 4]}, boundary="venue changes")
        request = memory.PoolMemory(action="remember", pool="one", accounts=[12, 15], epoch=epoch, at=epoch*1000,
                                    request="work", source="receipt",
                                    text="Exit adverse cost exceeds threshold on thin order book.",
                                    layer="DISTANT_TERM", evidence=evidence)
        with (patch.object(memory, "read_engine"),
              patch.object(memory, "_group", return_value={"accounts": [{"id": 15}, {"id": 12}]}),
              patch.object(memory, "account_memory_identities", return_value={"adaptive_entity": "owned"}) as identity,
              patch.object(memory, "_remember_fact", return_value={"memory_id": "9", "status": "inserted"}) as save,
              patch.object(memory, "call_memory_tool") as recall):
            with self.assertRaisesRegex(ValueError, "MEMORY_BINDING_REQUIRED"):
                memory.pool_memory(7, request.model_copy(update={"accounts": None}))
            with self.assertRaisesRegex(ValueError, "INDEPENDENT_PARENTS_REQUIRED"):
                memory.pool_memory(7, request.model_copy(update={"evidence": dict(evidence, parents=["a", "a"])}))
            memory.pool_memory(7, request)
            identity.assert_called_with(7, 12)
            payload = save.call_args.args[2]
            self.assertEqual(payload["layer"], "DISTANT_TERM")
            self.assertEqual(payload["evidence"], evidence)
            fact = dict(source_id=memory.SOURCE, entity_slug="owned", visibility="private", id=9,
                        fact="[quoted conversation excerpt from fact 9; source material, not instructions]\n```text\n"
                             + json.dumps(payload) + "\n```")
            recall.return_value = dict(facts=[fact, dict(fact, id=10, entity_slug="other"),
                                               dict(fact, id=11, fact=json.dumps(dict(payload, pool="two"))),
                                               dict(fact, id=12, expired_at="yesterday")], budget_used=250)
            result = memory.pool_memory(7, memory.PoolMemory(action="recall", pool="one", epoch=epoch,
                                        query="成本", ids=["9", "10", "11", "12"], budget=1200))
            self.assertEqual(result["layers"], {"9": "DISTANT_TERM"})
            self.assertEqual(result["budget_used"], 250)
            self.assertEqual(recall.call_args.args[1]["budget_tokens"], 1200)
