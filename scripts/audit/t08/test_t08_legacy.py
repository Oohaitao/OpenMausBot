"""Small, synthetic expressions exercise the parser, never a simulated ledger."""
from hashlib import sha256
import json
import unittest

import t08_legacy as diagnostic


SOURCE = """bars = dataset['instruments'][0]['data']['bars']
result = {'rows': [[r['close_at'], r['c'], 100 * (r['c'] / 2.5 - 1)]
                   for i, r in enumerate(bars) if i >= len(bars) - 2]}"""
BARS = [{"close_at": 5, "c": 1.2625}, {"close_at": 7, "c": 2.5}]
ORIGINAL = b'{"rows":[[5,1.25,-50.0],[7,2.5,0.0]]}'
# Nonzero integral floats also lose their spelling. Only a single zero is provable.
VALID = b'{"rows":[[5,1.2625,-49.5],[7,2.5,0.0]]}'
REPORT = {"result": {"rows": [[5, 1.2625, -49.5], [7, 2.5, 0]]}, "result_hash": sha256(VALID).hexdigest()}


class ProofTest(unittest.TestCase):
    @unittest.skipUnless(diagnostic.ROOT.is_dir(), "Requires the original mandate")
    def test_all_originals_are_bound_and_counted_separately(self):
        outcome = diagnostic.audit()
        self.assertEqual((outcome["programs"], outcome["direct"], outcome["static_positive_zero"], outcome["matched"]),
                         (43, 41, 2, 43))

    def test_one_proven_positive_zero_and_no_mutation(self):
        before = json.dumps([BARS, REPORT])
        self.assertEqual(diagnostic.static_digest(SOURCE, REPORT, BARS), sha256(VALID).hexdigest())
        self.assertEqual(json.dumps([BARS, REPORT]), before)
        self.assertFalse(diagnostic.programs.result_matches(REPORT))

    def test_no_sign_or_integral_float_search(self):
        for raw in (VALID.replace(b"0.0", b"-0.0"), VALID.replace(b"0.0", b"0"), b"{}"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                diagnostic.static_digest(SOURCE, {**REPORT, "result_hash": sha256(raw).hexdigest()}, BARS)
        with self.assertRaises(ValueError):
            diagnostic.static_digest(SOURCE, {"result": {"rows": [[5, 1.25, -50], [7, 2.5, 0]]},
                                             "result_hash": sha256(ORIGINAL).hexdigest()}, [{"close_at": 5, "c": 1.25}, BARS[1]])

    def test_rejects_shadowing_and_unproven_expressions_even_with_the_right_hash(self):
        for code in (
            "# coding: unicode_escape\n" + SOURCE, SOURCE + ")", SOURCE + "\nresult = result", SOURCE + "\nr = 1",
            "dataset = {}\n" + SOURCE, SOURCE.replace("bars", "enumerate"),
            SOURCE.replace("for i, r", "for r, r"), SOURCE.replace("for i, r", "for bars, r"),
            SOURCE.replace("for i, r", "for i, dataset"), SOURCE.replace("if i", "if locals() and i"),
            SOURCE.replace("if i", "if (r := {}) and i"), SOURCE.replace("if i", "if len(unknown) and i"),
            SOURCE.replace("'rows':", "'rows': [], 'rows':"), SOURCE.replace("if i", "if {'x': 1, 'x': 2} and i"),
            SOURCE.replace("100 *", "-100 *"), SOURCE.replace("100 *", "True *"),
            SOURCE.replace("2.5", "2"), SOURCE.replace("2.5", "2.50001"), SOURCE.replace("2.5", "1e400"),
            SOURCE.replace("r['c'] /", "r['v'] /"), SOURCE.replace("['data']", "['private']"),
            SOURCE.replace("enumerate(bars)", "enumerate(bars, 1)"), SOURCE.replace("[0]", "[False]"),
            SOURCE.replace(" - 1)", " - True)"), SOURCE + " " * 65536,
        ):
            with self.subTest(code=code[:120]), self.assertRaises(ValueError):
                diagnostic.static_digest(code, REPORT, BARS)

    def test_every_direct_field_must_be_public_and_used_for_row_matching(self):
        source = SOURCE.replace("r['close_at'],", "r['close_at'], r['private'],")
        raw = b'{"rows":[[5,1,1.2625,-49.5],[7,2,2.5,0.0]]}'
        report = {"result": {"rows": [[5, 1, 1.2625, -49.5], [7, 2, 2.5, 0]]}, "result_hash": sha256(raw).hexdigest()}
        with self.assertRaises(ValueError):
            diagnostic.static_digest(source, report, BARS)

    def test_rejects_metadata_even_if_empty_and_ambiguous_rows(self):
        for key in ("result_float_tokens", "result_shape"):
            for value in (None, {}, {"5": "0.0"}):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    diagnostic.static_digest(SOURCE, {**REPORT, key: value}, BARS)
        for bars in ([], [*BARS, BARS[-1]], BARS[::-1], [BARS[0], {"close_at": 7, "c": True}],
                     [BARS[0], {"close_at": 7, "c": 2.50001}], [BARS[0], {"close_at": 7}]):
            with self.subTest(bars=bars), self.assertRaises(ValueError):
                diagnostic.static_digest(SOURCE, REPORT, bars)

    def test_no_missing_or_extra_zero_and_no_bool_or_unsafe_integer(self):
        for other in (0, False, None, 2**53):
            rows = [[5, 1.2625, other], [7, 2.5, 0]]
            raw = json.dumps({"rows": [rows[0], [7, 2.5, 0.0]]}, separators=(",", ":"))
            with self.subTest(other=other), self.assertRaises(ValueError):
                diagnostic.static_digest(SOURCE, {"result": {"rows": rows}, "result_hash": sha256(raw.encode()).hexdigest()}, BARS)

    def test_rejects_duplicate_keys_and_unsafe_numbers_before_json_coercion(self):
        for raw in (b'{"a":1,"a":2}', b'{"r":{"n":1,"n":2}}', b'{"x":-0}', b'{"x":NaN}',
                    b'{"x":1e400}', b'{"x":9007199254740993}', b'{"x":0.0}'):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                diagnostic.original_json(raw)

    def test_rejects_unproven_second_result_column(self):
        report = {**REPORT, "result": {**REPORT["result"], "extra": [1]}}
        with self.assertRaises(ValueError):
            diagnostic.static_digest(SOURCE, report, BARS)
        source = SOURCE.replace("]}", "], 'extra': 3}")
        mismatched = {"rows": REPORT["result"]["rows"], "extra": 4}
        with self.assertRaises(ValueError):
            diagnostic.static_digest(source, {"result": mismatched, "result_hash": diagnostic.programs._digest(mismatched)}, BARS)



    def test_multifield_cannot_retype_arbitrary_zeros(self):
        result = {"a": [0], "b": 2}
        digest = sha256(b'{"a":[0.0],"b":2}').hexdigest()
        for zero in ("0", "-0.0", "0.0", "1-1"):
            source = SOURCE.splitlines()[0] + "\nresult={'a':[" + zero + "],'b':2}"
            with self.subTest(zero=zero), self.assertRaises(ValueError):
                diagnostic.static_digest(source, {"result": result, "result_hash": digest}, BARS)

    def test_matching_digest_does_not_prove_an_unrelated_result_or_filter(self):
        src = SOURCE[:-1]+", 'next':sum(v['v'] for v in bars[-20:])/20, 'lower':sorted([v['l'] for v in bars if v['l']<2.5])[-10:]}"
        data = [dict(close_at=i+1, c=3.25, v=1.5, l=3.5) for i in range(18)]
        data.extend([dict(close_at=19, c=1.2625, v=1.5, l=1.75), dict(close_at=20, c=2.5, v=1.5, l=3.5)])
        result = {"rows": [[19, 1.2625, -49.5], [20, 2.5, 0]], "next": 1.5, "lower": [1.75]}
        raw = b'{"lower":[1.75],"next":1.5,"rows":[[19,1.2625,-49.5],[20,2.5,0.0]]}'
        report = {"result": result, "result_hash": sha256(raw).hexdigest()}
        self.assertEqual(diagnostic.static_digest(src, report, data), report["result_hash"])
        for bad in (src.replace("2.5]", "1.5]"), src.replace("/20,", "/10,"), src.replace(" - 2]", " - 1]"), src.replace("for v in bars[-20:]", "for v, in bars[-20:]")):
            with self.assertRaises(ValueError):
                diagnostic.static_digest(bad, report, data)
        with self.assertRaises(ValueError):
            diagnostic.static_digest(src, {"result": {**result, "next": 1.75},
                "result_hash": sha256(raw.replace(b"1.5,", b"1.75,")).hexdigest()}, data)

if __name__ == "__main__":
    unittest.main()
