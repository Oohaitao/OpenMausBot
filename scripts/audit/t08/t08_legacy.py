"""Read-only T08 result-byte audit. The submitted source is parsed, never run."""
import ast
from datetime import datetime, timezone
from hashlib import sha256
import json
import math
from pathlib import Path
import sys
import warnings

QUANT = Path(__file__).resolve().parents[3] / "quant"
sys.path.insert(0, str(QUANT))
from scripts import l4_programs as programs, verify_l4_evidence as verifier

ROOT = Path("/var/lib/openmausbot/.openmausbot/mandates")
START, END = (int(datetime(2026, 12, d, tzinfo=timezone.utc).timestamp() * 1000) for d in (20, 29))
FIELDS = {"close_at", "available_at", "h", "l", "c", "v", "taker_buy_ratio"}


def require(ok):
    if not ok:
        raise ValueError("Unverified historical evidence")


def number(n):
    return (type(n) is int and abs(n) < 2**53 or
            type(n) is float and math.isfinite(n) and not n.is_integer())


def original_json(raw):
    def unique(pairs):
        result = dict(pairs)
        require(len(pairs) == len(result))
        return result

    def numeric(token):
        n = float(token) if any(c in token for c in ".eE") else int(token)
        require(token != "-0" and number(n))
        return n

    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_int=numeric,
                       parse_float=numeric, parse_constant=numeric)
    require(type(value) is dict)
    return value


def syntax(code):
    """Parse a closed, single-assignment subset into typed syntax, with no input or result access."""
    # The launcher consumes bytes. Disallow encoding cookies and Unicode identifier aliases.
    require(type(code) is str and 0 < len(code) <= 2048 and code.isascii() and "#" not in code)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            tree = ast.parse(code, feature_version=(3, 12))
    except (SyntaxError, Warning, RecursionError) as err:
        raise ValueError("Unsupported source") from err
    require(len(tree.body) in (2, 3) and len(list(ast.walk(tree))) <= 256)
    builtins = {"enumerate", "len", "sorted", "sum"}

    def name(node, bound):
        require(isinstance(node, ast.Name) and node.id.isascii()
                and node.id not in bound | builtins | {"result", "__debug__"})
        return node.id

    def term(n, bound):
        def child(node):
            return term(node, bound)

        if isinstance(n, ast.Name) and n.id in bound:
            return n.id
        if isinstance(n, ast.Constant):
            v = n.value
            require(type(v) is str or type(v) is int and abs(v) < 2**53
                    or type(v) is float and math.isfinite(v))
            return [type(v).__name__, v]
        if isinstance(n, ast.Subscript):
            if isinstance(n.slice, ast.Constant) and type(n.slice.value) is str:
                require(n.slice.value in FIELDS | {"instruments", "data", "bars", "book"})
            return ["get", child(n.value), child(n.slice)]
        if isinstance(n, ast.Slice) and not n.step:
            return ["slice", child(n.lower) if n.lower else None, child(n.upper) if n.upper else None]
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub):
            return ["neg", child(n.operand)]
        if isinstance(n, ast.BinOp) and type(n.op) in (ast.Mult, ast.Sub, ast.Div):
            return [type(n.op).__name__, child(n.left), child(n.right)]
        if isinstance(n, ast.Compare) and len(n.ops) == 1 and type(n.ops[0]) in (ast.GtE, ast.Lt, ast.In):
            return [type(n.ops[0]).__name__, child(n.left), child(n.comparators[0])]
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in builtins:
            require(len(n.args) == 1 and not n.keywords)
            return [n.func.id, child(n.args[0])]
        if isinstance(n, ast.List):
            return ["list", *map(child, n.elts)]
        if isinstance(n, (ast.ListComp, ast.GeneratorExp)):
            gen, = n.generators
            require(not gen.is_async and len(gen.ifs) <= 1)
            require(not isinstance(gen.target, ast.Tuple) or len(gen.target.elts) == 2)
            names = [name(t, bound) for t in (gen.target.elts if isinstance(gen.target, ast.Tuple) else [gen.target])]
            require(1 <= len(names) <= 2 and len(names) == len(set(names)))
            scope = bound | set(names)
            return [type(n).__name__, names, child(gen.iter), [term(f, scope) for f in gen.ifs], term(n.elt, scope)]
        raise ValueError("Unsupported expression")

    bindings, bound = [], {"dataset"}
    for statement in tree.body:
        require(isinstance(statement, ast.Assign) and len(statement.targets) == 1)
        target = statement.targets[0]
        if statement is tree.body[-1]:
            output = statement.value
            require(isinstance(target, ast.Name) and target.id == "result" and isinstance(output, ast.Dict))
            require(all(isinstance(k, ast.Constant) and type(k.value) is str for k in output.keys))
            keys = [k.value for k in output.keys]
            require(keys and len(keys) == len(set(keys)))
            return bindings, keys, [term(v, bound) for v in output.values]
        identifier = name(target, bound)
        bindings.append([identifier, term(statement.value, bound)])
        bound.add(identifier)


def zero_count(value):
    if type(value) is dict:
        return sum(map(zero_count, value.values()))
    if type(value) is list:
        return sum(map(zero_count, value))
    require(type(value) is str or number(value))
    return int(value == 0)


def get(name, field):
    return ["get", name, ["str", field]]


def literal(expr):
    tag, value = expr
    require(tag == "int" and type(value) is int or tag == "float" and type(value) is float)
    require(number(value) and value > 0)
    return value


def selected_positions(condition, alias, index, item, bars):
    """Recognize just the last N rows or an explicit list of close times."""
    test, = condition
    op, _, arg = test
    if op == "GtE":
        count = literal(arg[2])
        require(type(count) is int and count <= len(bars)
                and test == ["GtE", index, ["Sub", ["len", alias], ["int", count]]])
        return range(len(bars)-count, len(bars))
    require(op == "In" and test[1] == get(item, "close_at") and arg[0] == "list")
    times = list(map(literal, arg[1:]))
    require(times and all(type(t) is int for t in times) and times == sorted(set(times)))
    positions = [i for i, bar in enumerate(bars) if bar["close_at"] in times]
    require(len(positions) == len(times))
    return positions


def volumes(bars):
    # The fixed 3.12 sum path is for float inputs only.
    require(len(bars) == 20 and all(type(b.get("v")) is float and number(b["v"]) and b["v"] > 0 for b in bars))
    total = sum(b["v"] for b in bars)
    require(math.isfinite(total))
    return total


def volume_ratio(expr, alias, index, item, bars, pos):
    symbol, = expr[2][1][1]
    factors = [get(item, "v"), ["int", 20]]
    span = ["get", alias, ["slice", ["Sub", index, ["int", 20]], index]]
    denominator = ["sum", ["GeneratorExp", [symbol], span, [], get(symbol, "v")]]
    require(pos >= 20 and expr in (["Div", ["Mult", *factors], denominator],
                                   ["Div", ["Mult", *reversed(factors)], denominator]))
    volume = bars[pos]["v"]
    require(type(volume) is float and number(volume) and volume > 0)
    return volume * 20 / volumes(bars[pos-20:pos])


def suffix(expressions, data, alias, bars, book):
    """Validate every extra field. Unsupported expressions have no fallback."""
    if not expressions:
        return []
    first, second = expressions
    last = lambda n: ["slice", ["neg", ["int", n]], None]
    if first[0] == "Div":
        x, = first[1][1][1]
        y, = second[1][1][1]
        threshold = second[1][1][3][0][2]
        limit = literal(threshold)
        require(first == ["Div", ["sum", ["GeneratorExp", [x], ["get", alias, last(20)], [], get(x, "v")]], ["int", 20]])
        require(second == ["get", ["sorted", ["ListComp", [y], alias, [["Lt", get(y, "l"), threshold]],
                                                  get(y, "l")]], last(10)])
        require(all(number(b.get("l")) for b in bars))
        return [volumes(bars[-20:])/20, sorted(b["l"] for b in bars if b["l"] < limit)[-10:]]
    require(isinstance(data, str) and first == ["get", get(data, "book"), last(1)] and type(book) is list and book)
    kind, names, seq, conditions, body = second
    point, = names
    hi, lo = body[2][1][1], body[2][2][2]
    require(kind == "ListComp" and seq[0] == "list" and len(seq) > 1 and not conditions
            and body == ["list", point, ["Div", ["Sub", hi, point], ["Sub", point, lo]]])
    low, high = literal(lo), literal(hi)
    points = list(map(literal, seq[1:]))
    require(all(low < p < high for p in points))
    return [book[-1:], [[p, (high-p)/(p-low)] for p in points]]


def static_digest(code, report, bars, book=None):
    try:
        return _prove(code, report, bars, book)
    except (KeyError, IndexError, TypeError, ArithmeticError, RecursionError) as err:
        raise ValueError("Unverified historical evidence") from err


def _prove(code, report, bars, book):
    """Construct one exact typed result independently of the stored output."""
    require("result_shape" not in report and "result_float_tokens" not in report)
    result = report["result"]
    require(type(result) is dict and zero_count(result) == 1)
    require(type(bars) is list and 0 < len(bars) <= 2000 and all(
        type(b) is dict and type(b.get("close_at")) is int and number(b["close_at"])
        and b["close_at"] > 0 and number(b.get("c")) for b in bars))
    times = [b["close_at"] for b in bars]
    require(times == sorted(set(times)))
    bindings, keys, values = syntax(code)
    data = get(["get", get("dataset", "instruments"), ["int", 0]], "data")
    if len(bindings) == 2:
        require(bindings[0][1] == data)
        data = bindings[0][0]
    alias, target = bindings[-1]
    require(target == get(data, "bars") and keys == list(result) and len(keys) in (1, 3))
    kind, names, iterator, conditions, body = values[0]
    index, item = names
    require(kind == "ListComp" and iterator == ["enumerate", alias] and body[0] == "list")
    columns = body[1:]
    positions = selected_positions(conditions, alias, index, item, bars)
    direct = {j: k for j, expr in enumerate(columns) for k in FIELDS if expr == get(item, k)}
    require(len(direct) == len(set(direct.values())) and {"close_at", "c"} <= set(direct.values()))
    (col, formula), = [(j, expr) for j, expr in enumerate(columns) if j not in direct and expr[0] == "Mult"]
    scale, divisor = literal(formula[1]), literal(formula[2][1][2])
    require(type(scale) is int and type(divisor) is float and
            formula == ["Mult", ["int", scale], ["Sub", ["Div", get(item, "c"), ["float", divisor]], ["int", 1]]])
    rows, zeros = [], 0
    for pos in positions:
        b = bars[pos]
        line = []
        for j, expr in enumerate(columns):
            if j == col:
                value = scale * (b["c"] / divisor - 1)
                if value == 0:
                    require(b["c"] == divisor and math.copysign(1, value) == 1)
                    zeros += 1
                    line.append(value)
                    continue
            elif j in direct:
                value = b[direct[j]]
            else:
                value = volume_ratio(expr, alias, index, item, bars, pos)
            require(number(value) and value != 0)
            line.append(value)
        rows.append(line)
    require(zeros == 1)
    expected = dict(zip(keys, [rows, *suffix(values[1:], data, alias, bars, book)], strict=True))
    # Non-zero integral floats never match normalized input bytes. Only the
    # positive float at the known relative-return column can be normalized.
    def normalized(value):
        if type(value) is dict:
            return {k: normalized(v) for k, v in value.items()}
        if type(value) is list:
            return [normalized(v) for v in value]
        if type(value) is float and value == 0:
            return 0
        require(type(value) is str or number(value))
        return value
    require(normalized(expected) == result)
    digest = programs._digest(expected)
    require(digest == report["result_hash"])
    return digest


# One commitment to the entire window's frozen references, including the rejected event.
# The current ledger head is deliberately excluded. No per-program matching list.
WINDOW = "b9a99adf2d38bb64dfe61ed4381a094090d17e1c5d839c2cf136d6a5819764f7"


def read(key):
    require(verifier._is_sha256(key) and key == key.lower())
    path = ROOT / "objects" / key
    require(not path.is_symlink() and path.is_file() and path.stat().st_size <= 262144)
    raw = path.read_bytes()
    require(sha256(raw).hexdigest() == key)
    return original_json(raw)


def audit():
    require(sys.version_info[:3] == (3, 12, 16))
    db, = ROOT.glob("*.sqlite")
    require(not db.is_symlink())
    mandate = verifier.load_mandate_readonly(db)
    launcher = sha256((QUANT / "services/research_python_launcher.py").read_bytes()).hexdigest()
    refs, results = [], []
    for row in mandate["receipts"]:
        if row.get("action") != verifier._FROZEN_METHOD_ACTION or not START <= row["at"] < END:
            continue
        job, = (j for j in mandate["work"] if j["id"] == row["ref"])
        parent, = (j for j in mandate["work"] if j["id"] == row["work"])
        tool, = (r for r in mandate["receipts"] if r["kind"] == "tool" and r["work"] == job["id"])
        require(row["kind"] == "event" and job["stage"] == job["inputs"]["kind"] == "program"
                and parent["state"] == "done" and parent["revision"] == job["revision"])
        obs, args, report = programs._evidence(mandate, job, row, read)
        data = programs.dataset(obs, args)
        sample = read(row["result"])
        method = [report["code_hash"], report["runtime"], report["version"], report.get("signature"), sorted(report["result"])]
        require(sample["version"] == report["version"] and sample["method"] == sha256(
                json.dumps(method, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
                and sample["rule"] == "same_method_distinct_input_v1" and sample["cutoff"] == obs["as_of"]
                and obs["as_of"] * 1000 <= job["at"] and job["inputs"]["question"] == args["question"]
                and row["status"] == ("rejected" if sample["stance"] == "reject" else "frozen")
                and report["runtime"]["launcher"] == launcher and report["runtime"]["python"] == "3.12.16"
                and type(report["nonfinite_values"]) is int and report["nonfinite_values"] == 0
                and report["error"] is None and "result_shape" not in report and "result_float_tokens" not in report
                and programs._digest(data) == report["dataset_hash"]
                and [i["product"]["id"] for i in data["instruments"]] == report["products"])
        direct = programs.result_matches(report)
        if not direct:
            require(set(args) == {"snapshot", "code", "question"} and len(data["instruments"]) == 1)
            static_digest(args["code"], report, data["instruments"][0]["data"]["bars"], data["instruments"][0]["data"].get("book"))
        refs.append([mandate["id"], row["id"], row["at"], row["work"], row["ref"], row["input"],
                     row["result"], row["status"], tool["id"], tool["at"], tool["elapsedMs"], tool["input"],
                     job["at"], job["finished"], job["revision"], job["snapshot"]])
        results.append([row["id"], direct, report["result_hash"]])
    require(results and programs._digest(sorted(refs)) == WINDOW)
    direct = sum(r[1] for r in results)
    return dict(programs=len(results), direct=direct, static_positive_zero=len(results) - direct,
                matched=len(results), agreement=programs._digest(sorted(results)))


if __name__ == "__main__":
    try:
        print(json.dumps(audit(), separators=(",", ":")))
    except Exception:
        sys.exit("Unverified T08 window. No details emitted.")
