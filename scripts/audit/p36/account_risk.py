"""Home-Intel read-only check. Run with the Quant interpreter and PYTHONPATH=quant.

No balances, instruments, orders or past decisions are required. No business test is run.
"""
import json
import os
from pathlib import Path
import subprocess
from decimal import Decimal
from urllib.request import Request, build_opener, HTTPRedirectHandler, ProxyHandler

from dotenv import dotenv_values
from investment.authorization import read_grant
from investment.replay_risk import local_mandate, local_policy
from services.trading_settings import read_risk_settings


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("UNEXPECTED_REDIRECT")


def verify(condition):
    if not condition:
        raise ValueError("ACCOUNT_POLICY_MISMATCH")


def verify_paused(policy):
    verify(local_mandate() == (policy.owner, policy.pool, "paused"))
    grant = read_grant(policy.owner, policy.pool)
    verify(not grant["enabled"] and grant["binding"].startswith("um:"))
    return int(grant["binding"].split(":")[1])


def main():
    env = dotenv_values("/etc/openmausbot/quant.env")
    os.environ.update({k: env[k] for k in ("DATABASE_URL", "INVESTMENT_STATE_DIR") if env.get(k)})
    policy = local_policy()
    account = verify_paused(policy)
    local = policy.limits.model_dump()
    verify(read_risk_settings(policy.owner, account, "CRYPTO")["limits"] == local)

    def read(path, body=None):
        headers = {"Authorization": "Bearer " + env["QUANT_ENGINE_TOKEN"],
                   "X-Quant-User-Id": str(policy.owner), "Content-Type": "application/json"}
        request = Request("http://127.0.0.1:8165" + path, headers=headers,
                          data=json.dumps(body).encode() if body is not None else None)
        with build_opener(ProxyHandler({}), LocalOnly()).open(request, timeout=10) as response:
            return json.load(response)

    settings = read(f"/trading/risk-settings?market_type=CRYPTO&account_id={account}")
    # Test the same read path as the editor. Never forward the Quant credential to the host.
    url = f"http://127.0.0.1:8799/api/quant/trading/risk-settings?market_type=CRYPTO&account_id={account}"
    with build_opener(ProxyHandler({}), LocalOnly()).open(url, timeout=10) as response:
        verify(json.load(response)["limits"] == local)
    replay = read("/investment/replay-risk", {"pool": policy.pool})
    verify(settings["limits"] == local == replay["limits"] and replay["version"] == policy.version)
    # No intent, balance, quote or pre-supplied limits. The API must resolve the owner and account.
    assessment = read("/investment/risk", {
        "snapshot": {"id": "policy-check", "scope": {"pool": policy.pool}, "instruments": [],
                     "portfolio": {"pool": policy.pool, "venue": "binance", "status": "MISSING",
                                   "execution_account_id": account}},
        "targets": [],
    })
    verify(assessment["accountGrant"]["account_id"] == account and not assessment["accountGrant"]["enabled"])
    verify(assessment["status"] == "NO_INTENT" and not assessment["orders_authorized"]
           and assessment["orders_sent"] == 0 and assessment["risk_parameters"] == local)
    source = """
import { readFileSync } from "node:fs";
import { limitsForAgent, sameAccountRisk } from "./server/agency/account-risk.ts";
import { accountRiskFields as keys, isLeverage, riskInput, riskLimit } from "./shared/account-risk.ts";
const { limits, risk } = JSON.parse(readFileSync(0, "utf8"));
const shown = limitsForAgent(limits), projected = {};
if (!sameAccountRisk({portfolio:{limits}},risk) || !shown) throw Error();
for (const k of keys) {
  const n = riskInput(k,limits[k]);
  if (riskLimit(k,n)!==limits[k] || shown[k] !== (isLeverage(k)?n:n+"%")) throw Error();
  projected[k] = n;
}
process.stdout.write(JSON.stringify(projected));
"""
    result = subprocess.run(["node", "--input-type=module", "-e", source],
                            cwd=Path(__file__).resolve().parents[3], capture_output=True, timeout=12,
                            input=json.dumps({"limits": local, "risk": {"risk_parameters": assessment["risk_parameters"],
                                "market_leverage_caps": assessment["market_leverage_caps"]}}), text=True, check=True)
    shown = json.loads(result.stdout, parse_float=Decimal)
    verify(set(shown) == set(local) == {"margin_per_entry", "margin_total", "stop_risk", "min_leverage", "max_leverage", "stop_min", "take_profit_min"})
    for key, value in local.items():
        verify(shown[key] == Decimal(str(value)) * (1 if key in ("min_leverage","max_leverage") else 100))
    policy.check_current()
    verify(verify_paused(policy) == account)
    print("Matched host and Quant settings, preflight, replay, UI conversion and agent projection. "
          "5 percentages and 2 leverage multiples. Paused, no intent or order.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        raise SystemExit("Account verification failed: " + type(error).__name__) from None
