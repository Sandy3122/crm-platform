#!/usr/bin/env python3
"""CRM AI region guard proof (PADR-057; PADR-054 gate 3; PADR-056).

Run under the AI gateway role in the NON-PRODUCTION AWS account, source Region Mumbai.
Sends only the text "ping". No patient data, ever.

  python guard_check.py                 live checks against AWS (needs credentials of the gateway role)
  python guard_check.py --cloudtrail    run 15+ minutes later: confirm where the calls were processed
  python guard_check.py --selftest      offline logic test with fake clients (no AWS)

Exit code 0 only if every required check PASSED. INCONCLUSIVE counts as a failure.
"""
import argparse, datetime, json, sys

ALLOWED = {"ap-south-1", "ap-south-2"}
SOURCE = "ap-south-1"
OTHER = "us-east-1"
PING = [{"role": "user", "content": [{"text": "ping"}]}]


def arn_region(arn):
    return arn.split(":")[3]  # global profiles have an empty Region field


def contract_check(bedrock, profile_id):
    """Daily check in production: every destination of an 'in.' profile is Mumbai or Hyderabad."""
    p = bedrock.get_inference_profile(inferenceProfileIdentifier=profile_id)
    regions = {arn_region(m["modelArn"]) for m in p["models"]}
    return regions <= ALLOWED, sorted(regions)


def converse_code(runtime, model_id, error_cls):
    try:
        runtime.converse(modelId=model_id, messages=PING, inferenceConfig={"maxTokens": 5})
        return "OK"
    except error_cls as e:  # botocore ClientError
        return e.response["Error"]["Code"]


def run(bedrock, runtime, bedrock_other, error_cls, only=None):
    results = []  # (name, status, detail)
    profiles = bedrock.list_inference_profiles(typeEquals="SYSTEM_DEFINED")["inferenceProfileSummaries"]
    ids = [p["inferenceProfileId"] for p in profiles]
    india = [i for i in ids if i.startswith("in.") and (not only or only in i)]
    glob = [i for i in ids if i.startswith("global.") and (not only or only in i)]

    if not india:
        results.append(("india profile exists", "FAIL", "no in.* profile visible to this role"))
    for i in india:
        ok, regions = contract_check(bedrock, i)
        results.append((f"contract {i}", "PASS" if ok else "FAIL", f"destinations {regions}"))
        code = converse_code(runtime, i, error_cls)
        results.append((f"india call works {i}", "PASS" if code == "OK" else "FAIL", code))

    if not glob:
        results.append(("global profile exists to attack", "INCONCLUSIVE",
                        "no global.* profile listed; the deny cannot be proven"))
    for g in glob:
        code = converse_code(runtime, g, error_cls)
        status = "PASS" if code == "AccessDeniedException" else ("FAIL" if code == "OK" else "INCONCLUSIVE")
        results.append((f"global call refused {g}", status, code))

    try:
        bedrock_other.list_foundation_models()
        results.append((f"{OTHER} refused", "FAIL", "call succeeded"))
    except error_cls as e:
        code = e.response["Error"]["Code"]
        results.append((f"{OTHER} refused", "PASS" if code == "AccessDeniedException" else "INCONCLUSIVE", code))
    return results


def cloudtrail_check(cloudtrail, minutes=60):
    start = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=minutes)
    seen, bad = 0, []
    for name in ("Converse", "InvokeModel"):
        for page in cloudtrail.get_paginator("lookup_events").paginate(
                LookupAttributes=[{"AttributeKey": "EventName", "AttributeValue": name}], StartTime=start):
            for ev in page["Events"]:
                data = json.loads(ev["CloudTrailEvent"])
                region = (data.get("additionalEventData") or {}).get("inferenceRegion")
                seen += 1
                if region and region not in ALLOWED:
                    bad.append((ev["EventId"], region))
    status = "PASS" if seen and not bad else ("INCONCLUSIVE" if not seen else "FAIL")
    return [("cloudtrail inferenceRegion within India", status, f"events {seen}, outside {bad}")]


def report(results):
    for name, status, detail in results:
        print(f"{status:12} {name}  [{detail}]")
    ok = all(s == "PASS" for _, s, _ in results)
    print("RESULT:", "ALL PASSED" if ok else "NOT PROVEN")
    return 0 if ok else 1


# ---------- offline self-test (fake clients) ----------
class FakeError(Exception):
    def __init__(self, code): self.response = {"Error": {"Code": code}}

class FakeBedrock:
    def __init__(self, profiles, dest): self.profiles, self.dest = profiles, dest
    def list_inference_profiles(self, typeEquals): return {"inferenceProfileSummaries": [{"inferenceProfileId": p} for p in self.profiles]}
    def get_inference_profile(self, inferenceProfileIdentifier):
        return {"models": [{"modelArn": f"arn:aws:bedrock:{r}::foundation-model/m"} for r in self.dest[inferenceProfileIdentifier]]}

class FakeRuntime:
    def __init__(self, ok): self.ok = ok
    def converse(self, modelId, **kw):
        if modelId not in self.ok: raise FakeError("AccessDeniedException")

class FakeOther:
    def __init__(self, allowed): self.allowed = allowed
    def list_foundation_models(self):
        if not self.allowed: raise FakeError("AccessDeniedException")

def selftest():
    good_dest = {"in.m": ["ap-south-1", "ap-south-2"], "global.m": [""]}
    cases = [
        ("good world", ["in.m", "global.m"], good_dest, {"in.m"}, False, 0),
        ("global call succeeds", ["in.m", "global.m"], good_dest, {"in.m", "global.m"}, False, 1),
        ("in. profile routes to us-east-1", ["in.m", "global.m"], {"in.m": ["ap-south-1", "us-east-1"], "global.m": [""]}, {"in.m"}, False, 1),
        ("other Region reachable", ["in.m", "global.m"], good_dest, {"in.m"}, True, 1),
        ("no global profile to attack", ["in.m"], {"in.m": ["ap-south-1"]}, {"in.m"}, False, 1),
        ("india call blocked by our own policy", ["in.m", "global.m"], good_dest, set(), False, 1),
    ]
    failed = 0
    for name, profiles, dest, ok_calls, other_open, want in cases:
        print(f"--- {name}")
        got = report(run(FakeBedrock(profiles, dest), FakeRuntime(ok_calls), FakeOther(other_open), FakeError))
        if got != want:
            print(f"SELFTEST FAILED: expected exit {want}, got {got}"); failed += 1
    print("SELFTEST", "FAILED" if failed else "OK")
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--cloudtrail", action="store_true")
    ap.add_argument("--only", help="limit to profiles whose id contains this text, e.g. sonnet")
    a = ap.parse_args()
    if a.selftest:
        return selftest()
    import boto3
    from botocore.exceptions import ClientError
    if a.cloudtrail:
        return report(cloudtrail_check(boto3.client("cloudtrail", region_name=SOURCE)))
    return report(run(boto3.client("bedrock", region_name=SOURCE),
                      boto3.client("bedrock-runtime", region_name=SOURCE),
                      boto3.client("bedrock", region_name=OTHER), ClientError, a.only))

if __name__ == "__main__":
    sys.exit(main())
