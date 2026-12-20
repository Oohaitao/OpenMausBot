"""A disposable calculation over a public projection of an investment observation."""
import ast
from copy import deepcopy
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import time
from uuid import uuid4

from services.research_artifacts import ArtifactStore, encoded, sha
from services.research_python_contract import deployment_enabled
from services.research_process_runner import LAUNCHER
from services.research_python_policy import check_code


VERSION = "program/1"
RESULT_BYTES = 64 * 1024
FIELDS = {
    "bars": ("t", "close_at", "available_at", "o", "h", "l", "c", "v", "q", "minutes", "session"),
    "book": ("t", "available_at", "best_bid_avg", "best_ask_avg", "spread_avg", "imbalance_avg", "sample_count"),
    "derivatives": ("t", "available_at", "open_interest", "funding_rate", "mark_price", "oracle_price"),
    "factors": ("timestamp", "available_at", "close_at", "factor_name", "factor_category", "value", "unit", "period"),
    "signals": ("t", "available_at", "signal_name", "trigger_value"),
    "news": ("t", "available_at", "title", "source_domain", "source_url"),
}


def _select(item, names):
    return {field: item[field] for field in names if field in item}


def market_dataset(snapshot):
    """No owner, balance, orders, mandate, private note or caller-defined field enters the child."""
    at = snapshot["as_of"]
    if at > int(time()):
        raise ValueError("FUTURE_SNAPSHOT")
    scope = snapshot["scope"]
    dataset = dict(schema_version=VERSION, as_of=at, interval=scope["interval"],
                   feeBps=scope.get("feeBps"), slippageBps=scope.get("slippageBps"), instruments=[])
    for item in snapshot["instruments"]:
        product = _select(item["product"], ("id", "base", "market", "venue", "symbol", "kind", "currency",
                                           "settlement", "multiplier", "underlying"))
        if product["id"] not in scope["products"]:
            raise ValueError("PRODUCT_OUTSIDE_SNAPSHOT")
        data = {}
        for key in scope["include"]:
            if key not in FIELDS:
                continue
            rows = []
            for row in item["data"].get(key, []):
                event = row.get("close_at", row.get("t"))
                seen = row.get("available_at")
                if event is not None and seen is not None and event <= seen <= at:
                    rows.append(_select(row, FIELDS[key]))
            data[key] = rows
        units = _select(item.get("units", {}), ("time", "price", "volume", "q", "funding_rate", "open_interest"))
        dataset["instruments"].append(dict(product=product, data=data, units=units,
                                            missing=[key for key, rows in data.items() if not rows]))
    if not any(any(item["data"].values()) for item in dataset["instruments"]):
        raise ValueError("NO_VISIBLE_MARKET_INPUT")
    return dataset


def skill_dataset(dataset, inputs, product=None):
    """Validate the script's declared inputs after the as-of filter, before any code runs."""
    items = dataset["instruments"]
    single = inputs["inputMode"] == "single"
    if single and product:
        items = [item for item in items if item["product"]["id"] == product]
    if (single and len(items) != 1) or (not single and (product or len(items) < 2)):
        raise ValueError("SKILL_PRODUCT_SELECTION_REQUIRED")
    dataset["instruments"] = items
    fields = {}
    for path in inputs["requiredFields"]:
        group, _, field = path.partition(".")
        if field not in FIELDS.get(group, ()):
            raise ValueError("SKILL_UNKNOWN_FIELD")
        fields.setdefault(group, set()).add(field)
    if inputs["minimumBars"] and "bars" not in fields:
        raise ValueError("SKILL_BARS_NOT_DECLARED")
    signature = dict(schema=VERSION, instruments=[])
    if inputs["intervalMode"] == "fixed":
        signature["interval"] = dataset["interval"]
    for item in items:
        # A pair keeps both identities and their order. A single-product method can move
        # to a different symbol with the same market, contract and measurement units.
        identity = _select(item["product"], ("market", "kind", "currency", "settlement", "multiplier"))
        if not single:
            identity.update(_select(item["product"], ("id", "venue")))
        unit_keys = {"time"}
        selected = {}
        for source, names in fields.items():
            rows = item["data"].get(source)
            if not rows or any(row.get(name) is None for row in rows for name in names):
                raise ValueError("SKILL_MISSING_FIELD")
            if source == "bars" and len(rows) < inputs["minimumBars"]:
                raise ValueError("SKILL_TOO_FEW_BARS")
            if source == "bars":
                if names.intersection(("o", "h", "l", "c")):
                    unit_keys.add("price")
                if "v" in names:
                    unit_keys.add("volume")
                if "q" in names:
                    unit_keys.add("q")
            if source in ("book", "derivatives"):
                unit_keys.add("price")
                unit_keys.update(names.intersection(("funding_rate", "open_interest")))
            if source == "factors":
                identity["factors"] = sorted({(str(r.get("factor_name")), str(r.get("unit"))) for r in rows})
                identity["factors"] = [list(pair) for pair in identity["factors"]]
            selected[source] = [_select(row, sorted(names | {"t", "close_at", "available_at"})) for row in rows]
        if any(not item["units"].get(key) for key in unit_keys):
            raise ValueError("SKILL_MISSING_UNIT")
        item.update(data=selected, missing=[], units=_select(item["units"], sorted(unit_keys)))
        signature["instruments"].append(dict(product=identity, units=item["units"]))
    return signature


def _command(directory):
    args = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    for location in ("/usr", "/lib", "/lib64"):
        if Path(location).is_dir():
            args.extend(["--ro-bind", location, location])
    # uv-managed Python runtimes can be outside /usr. Expose only the interpreter and installed libraries.
    for root in dict.fromkeys((sys.base_prefix, sys.prefix)):
        if Path(root).is_relative_to("/usr"):
            continue
        if not (Path(root) / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}").is_dir():
            raise OSError("PYTHON_PREFIX_UNAVAILABLE")
        args.extend(["--ro-bind", root, root])
    # uv 的虚拟环境会指向主次版本别名，sys.base_prefix 是补丁版本的真实目录。
    # 仅映射解释器的这条别名，保留原有隔离和虚拟环境依赖。
    binary = Path(sys.executable)
    while binary.is_symlink():
        target = binary.readlink()
        binary = target if target.is_absolute() else binary.parent / target
        alias = binary.parent.parent
        if alias != Path(sys.base_prefix) and alias.resolve() == Path(sys.base_prefix):
            args.extend(["--symlink", sys.base_prefix, str(alias)])
            break
    return [*args, "--ro-bind", str(LAUNCHER), "/launcher.py", "--bind", str(directory), "/work",
            "--chdir", "/work", sys.executable, "-I", "-B", "/launcher.py", "manifest.json"]


def _compute(report, dataset, script):
    uid = int(os.getenv("RESEARCH_PYTHON_UID") or 0)
    gid = int(os.getenv("RESEARCH_PYTHON_GID") or 0)
    if not deployment_enabled("RESEARCH_PYTHON_ENABLED") or uid <= 0 or gid <= 0 or uid == os.getuid():
        raise OSError("PYTHON_RUNNER_DISABLED")
    manifest = dict(experiment_id=report["run_id"], code_hash=report["code_hash"], dataset_hash=report["dataset_hash"],
                    limits=dict(cpu_seconds=12, memory_bytes=2048 * 1024 * 1024,
                                artifact_bytes=1024 * 1024, result_bytes=RESULT_BYTES))
    env = {"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin",
           "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "MKL_NUM_THREADS": "1"}
    with tempfile.TemporaryDirectory() as root, tempfile.TemporaryFile() as log:
        store = ArtifactStore(root)
        key = report["run_id"]
        directory = store.directory(key, create=True)
        store.write(key, "dataset.json", dataset)
        store.write(key, "research.py", script)
        store.write(key, "manifest.json", manifest)
        os.chown(root, -1, gid)
        os.chmod(root, 0o710)
        for path in [directory, *directory.iterdir()]:
            os.chown(path, uid, gid)
        process = subprocess.run(_command(directory), user=uid, group=gid, extra_groups=[], umask=0o077,
                                 env=env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=log, timeout=20)
        if process.returncode:
            log.seek(0)
            error = log.read(4096).decode(errors="replace").strip()
            if error.startswith("bwrap:"):
                raise OSError("ISOLATION_UNAVAILABLE")
            report["diagnostic"] = {"message": error[-500:]}
            raise ValueError("PYTHON_PROCESS_FAILED")
        raw = store.read(key, "result.json", RESULT_BYTES)
        receipt = json.loads(store.read(key, "done.json", 1024 * 1024))
        if (receipt["experiment_id"] != key or receipt["result_sha256"] != sha(raw)
                or receipt["uid"] != uid or receipt["gid"] != gid
                or receipt["code_hash"] != report["code_hash"] or receipt["dataset_hash"] != report["dataset_hash"]
                or sha(store.read(key, "research.py")) != report["code_hash"]
                or sha(store.read(key, "dataset.json")) != report["dataset_hash"]):
            raise ValueError("RESULT_RECEIPT_MISMATCH")
        report["nonfinite_values"] = len(receipt.get("result_normalization", []))
        return json.loads(raw)


def runner_probe():
    """Exercise the real launcher with a constant math identity. No private or market data."""
    code = "from qtmath.check import min_track_record_length\nresult = {'ready': min_track_record_length(1, 0, 0, 3) > 0}"
    try:
        check_code(code, extra_imports=("qtmath",))
        script = code.encode()
        dataset = encoded({})
        report = dict(run_id=str(uuid4()), code_hash=sha(script), dataset_hash=sha(dataset))
        result = _compute(report, dataset, script)
        return dict(ok=result.get("ready") is True, version=importlib.metadata.version("quant-trading-math"))
    except (OSError, ValueError, subprocess.TimeoutExpired, importlib.metadata.PackageNotFoundError):
        return dict(ok=False)


def run_program(snapshot, code, question, *, product=None, inputs=None, expected=None):
    script = code.encode("utf-8")
    report = dict(version=VERSION, run_id=str(uuid4()), input=snapshot.get("id"), as_of=snapshot.get("as_of"),
                  question=question, code_hash=sha(script), dataset_hash=None, result=None, error=None,
                  independent_validation=False, realized_profit=None, orders_sent=0, orders_authorized=False)
    try:
        tree = check_code(code, extra_imports=("qtmath",))
        packages = ["numpy", "pandas", "scipy"]
        # Existing methods keep their original fingerprint unless they actually import qtmath.
        if any((isinstance(n, ast.ImportFrom) and (n.module or "").split(".")[0] == "qtmath") or
               (isinstance(n, ast.Import) and any(a.name.split(".")[0] == "qtmath" for a in n.names))
               for n in ast.walk(tree)):
            packages.append("quant-trading-math")
        data = market_dataset(snapshot)
        if inputs:
            signature = skill_dataset(data, inputs, product)
            report["signature"] = signature
            if expected is not None and inputs["inputMode"] == "single":
                # Older single-product signatures included the venue. Keep the stored sample intact.
                expected = deepcopy(expected)
                for item in expected.get("instruments", []):
                    item["product"].pop("venue", None)
            if expected is not None and signature != expected:
                raise ValueError("SKILL_INCOMPATIBLE_INPUT")
        report["products"] = [item["product"]["id"] for item in data["instruments"]]
        dataset = encoded(data)
        report["dataset_hash"] = sha(dataset)
        report["runtime"] = dict(python=sys.version.split()[0], launcher=sha(LAUNCHER.read_bytes()),
                                 packages={name: importlib.metadata.version(name) for name in packages})
        result = _compute(report, dataset, script)
        if not isinstance(result, dict) or not result:
            raise ValueError("RESULT_MUST_BE_NONEMPTY_OBJECT")
        report.update(status="COMPLETED", result=result, result_hash=sha(encoded(result)))
    except subprocess.TimeoutExpired:
        report.update(status="FAILED", error="PYTHON_TIMEOUT")
    except (OSError, importlib.metadata.PackageNotFoundError) as exc:
        reason = str(exc)
        report.update(status="UNAVAILABLE", error=reason if reason.isidentifier() and reason.isupper() else "PYTHON_RUNTIME_UNAVAILABLE")
    except (AttributeError, TypeError, KeyError, ValueError, RecursionError) as exc:
        reason = str(exc)
        report.update(status="FAILED", error=reason if reason.isidentifier() and reason.isupper() else "INVALID_MARKET_INPUT")
        if hasattr(exc, "diagnostic"):
            report["diagnostic"] = exc.diagnostic
    return report
