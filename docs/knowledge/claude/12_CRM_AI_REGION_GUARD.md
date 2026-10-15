# CRM AI Region Guard (Bedrock India-only) — policies and proof

Status: PREPARED 2026-10-13, NOT YET RUN IN AWS. Written in Stage 14 for PADR-057 G (implements PADR-056 Target A policy and PADR-054 gate 3, residency part). Owner request (2026-10-13): "implement this in the simplest reliable way and test that requests cannot be routed outside the approved Regions."

What was tested here (offline, no AWS account exists yet):
- Both policy files are valid JSON (SCP 1,485 characters minified; the SCP limit is 5,120).
- `policy_logic_test.py` evaluates the policy text against 12 made-up requests (all as expected): India profile to Mumbai or Hyderabad allowed; global profile, global profile with a US destination, `apac.` profile and an India profile routed to us-east-1 refused; in-Region open model allowed; other-Region and global-service cases for the SCP.
- `guard_check.py --selftest` runs the proof script against fake clients in six situations (good world, global call succeeds, `in.` profile routing to us-east-1, other Region reachable, no global profile to attack, own policy blocking the India call): every bad world fails the script, the good world passes.
- The script was also run against real boto3 clients with stubbed responses: boto3 accepted every call parameter against its service model.

What is NOT proven until the script runs in AWS:
- That AWS evaluates these conditions the way the AWS documentation describes (the global deny is AWS's own documented SCP; the `in.*`-only deny and the Region deny are adaptations of AWS's documented patterns).
- The real model and profile IDs (the AWS India blog page had a typo in one ID; the script discovers profiles from the account, so nothing is hard-coded).
- Region-deny side effects on other services (test in the non-production account before the organization is touched).

How to run (owner or developer, after the AWS accounts exist, Hyderabad enabled and model access granted):
1. In the NON-PRODUCTION account only, attach `scp_ai_region_guard.json` to a test OU (replace the break-glass role name), and give the AI gateway role the `iam_ai_gateway_role.json` policy with `<ACCOUNT_ID>`, `<MODEL_ID>` and `<IN_REGION_MODEL_ID>` filled from `aws bedrock list-inference-profiles --region ap-south-1`.
2. Run `python guard_check.py` under the gateway role (not an administrator or the break-glass role). All lines must say PASS.
3. Fifteen minutes or more later run `python guard_check.py --cloudtrail`: every Converse or InvokeModel event must show an `inferenceRegion` of ap-south-1 or ap-south-2.
4. Keep the output as the evidence for PADR-054 gate 3 and the Stage 15 audit. Repeat after any change to the policies, the allow-list or the model list.
5. In production the same contract check (the `contract` lines) runs daily from the gateway; a FAIL removes the profile from use and alerts platform operations (PADR-054 B).

Layers (each one alone should stop a global call; the proof checks they all do):
1. IAM: the gateway role is allowed only the `in.` profile, the model in Mumbai and Hyderabad under that profile, and named in-Region models in Mumbai. Anything else is denied by default.
2. SCP: an explicit deny for global profiles (AWS-documented), a deny for any profile that is not `in.*`, and a Region deny outside Mumbai and Hyderabad. Do not add `unspecified` to the allowed Regions (AWS guidance: global requests carry that value).
3. Gateway code: allow-list of exact model IDs (PADR-054 B), refusal of anything else, fail closed with hand-off.
4. Evidence: daily contract check of profile destinations and CloudTrail `inferenceRegion`.

Files follow.

## scp_ai_region_guard.json

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyBedrockGlobalInference",
      "Effect": "Deny",
      "Action": "bedrock:*",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "unspecified" },
        "ArnLike": { "bedrock:InferenceProfileArn": "arn:aws:bedrock:*:*:inference-profile/global.*" }
      }
    },
    {
      "Sid": "DenyBedrockProfilesOtherThanIndia",
      "Effect": "Deny",
      "Action": "bedrock:*",
      "Resource": "*",
      "Condition": {
        "Null": { "bedrock:InferenceProfileArn": "false" },
        "ArnNotLike": { "bedrock:InferenceProfileArn": "arn:aws:bedrock:*:*:inference-profile/in.*" }
      }
    },
    {
      "Sid": "DenyAllOutsideIndia",
      "Effect": "Deny",
      "NotAction": [
        "a4b:*", "acm:*", "aws-marketplace-management:*", "aws-marketplace:*", "aws-portal:*",
        "budgets:*", "ce:*", "chime:*", "cloudfront:*", "config:*", "cur:*", "directconnect:*",
        "ec2:DescribeRegions", "ec2:DescribeTransitGateways", "ec2:DescribeVpnGateways",
        "fms:*", "globalaccelerator:*", "health:*", "iam:*", "importexport:*", "kms:*",
        "mobileanalytics:*", "networkmanager:*", "organizations:*", "pricing:*",
        "route53:*", "route53domains:*", "route53-recovery-cluster:*",
        "route53-recovery-control-config:*", "route53-recovery-readiness:*",
        "s3:GetAccountPublic*", "s3:ListAllMyBuckets", "s3:ListMultiRegionAccessPoints",
        "s3:PutAccountPublic*", "shield:*", "sts:*", "support:*", "trustedadvisor:*",
        "waf-regional:*", "waf:*", "wafv2:*", "wellarchitected:*"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:RequestedRegion": ["ap-south-1", "ap-south-2"] },
        "ArnNotLike": { "aws:PrincipalARN": ["arn:aws:iam::*:role/CrmBreakGlassAdmin"] }
      }
    }
  ]
}
```

## iam_ai_gateway_role.json

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowIndiaProfile",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": "arn:aws:bedrock:ap-south-1:<ACCOUNT_ID>:inference-profile/in.<MODEL_ID>"
    },
    {
      "Sid": "AllowIndiaProfileDestinationModels",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:ap-south-1::foundation-model/<MODEL_ID>",
        "arn:aws:bedrock:ap-south-2::foundation-model/<MODEL_ID>"
      ],
      "Condition": {
        "StringEquals": {
          "bedrock:InferenceProfileArn": "arn:aws:bedrock:ap-south-1:<ACCOUNT_ID>:inference-profile/in.<MODEL_ID>"
        }
      }
    },
    {
      "Sid": "AllowInRegionModelsMumbaiOnly",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": ["arn:aws:bedrock:ap-south-1::foundation-model/<IN_REGION_MODEL_ID>"]
    },
    {
      "Sid": "ReadProfilesForContractCheck",
      "Effect": "Allow",
      "Action": ["bedrock:GetInferenceProfile", "bedrock:ListInferenceProfiles"],
      "Resource": "*"
    }
  ]
}
```

## guard_check.py

```python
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
```

## policy_logic_test.py

```python
#!/usr/bin/env python3
"""Offline test of the POLICY LOGIC in scp_ai_region_guard.json and iam_ai_gateway_role.json.
It evaluates Deny/Allow statements for made-up requests. It does NOT prove AWS behaves this way:
the live proof is guard_check.py. This catches mistakes in the policy text before it is applied."""
import fnmatch, json, sys

def like(val, pats):
    pats = pats if isinstance(pats, list) else [pats]
    return any(fnmatch.fnmatchcase(val, p) for p in pats)

def cond_ok(cond, ctx):
    for op, kv in (cond or {}).items():
        for key, want in kv.items():
            have = ctx.get(key)
            if op == "StringEquals":
                ok = have is not None and have in (want if isinstance(want, list) else [want])
            elif op == "StringNotEquals":
                ok = have is None or have not in (want if isinstance(want, list) else [want])
            elif op in ("ArnLike", "StringLike"):
                ok = have is not None and like(have, want)
            elif op == "ArnNotLike":
                ok = have is None or not like(have, want)
            elif op == "Null":
                ok = (have is None) == (want == "true")
            else:
                raise ValueError(op)
            if not ok:
                return False
    return True

def action_match(st, action):
    if "Action" in st:
        return like(action, st["Action"])
    return not like(action, st["NotAction"])

def denied(scp, action, ctx, resource="*"):
    return [s["Sid"] for s in scp["Statement"] if s["Effect"] == "Deny" and action_match(s, action)
            and like(resource, s.get("Resource", "*")) and cond_ok(s.get("Condition"), ctx)]

def allowed(iam, action, resource, ctx):
    return any(s["Effect"] == "Allow" and action_match(s, action) and like(resource, s["Resource"])
               and cond_ok(s.get("Condition"), ctx) for s in iam["Statement"])

def load(f, **subs):
    t = open(f).read()
    for k, v in subs.items(): t = t.replace(k, v)
    return json.loads(t)

SCP = load("scp_ai_region_guard.json")
IAM = load("iam_ai_gateway_role.json", **{"<ACCOUNT_ID>": "111122223333", "<MODEL_ID>": "anthropic.claude-sonnet-5",
                                         "<IN_REGION_MODEL_ID>": "qwen.qwen3-next-80b"})
ACC = "111122223333"
IN = f"arn:aws:bedrock:ap-south-1:{ACC}:inference-profile/in.anthropic.claude-sonnet-5"
GLB = f"arn:aws:bedrock:ap-south-1:{ACC}:inference-profile/global.anthropic.claude-sonnet-5"
APAC = f"arn:aws:bedrock:ap-south-1:{ACC}:inference-profile/apac.amazon.nova-lite-v1:0"
A = "bedrock:InvokeModel"

def invoke(profile_arn, fm_arn, fm_region, principal="arn:aws:iam::111122223333:role/CrmAiGateway"):
    """Bedrock evaluates the profile resource (source Region) and the model resource (destination Region)."""
    p_ctx = {"aws:RequestedRegion": "ap-south-1", "aws:PrincipalARN": principal}
    m_ctx = {"aws:RequestedRegion": fm_region, "aws:PrincipalARN": principal, "bedrock:InferenceProfileArn": profile_arn}
    d = denied(SCP, A, p_ctx, profile_arn) + denied(SCP, A, m_ctx, fm_arn)
    ok = allowed(IAM, A, profile_arn, p_ctx) and allowed(IAM, A, fm_arn, m_ctx)
    return ok and not d, d

M = "anthropic.claude-sonnet-5"
cases = [
    ("india profile -> Mumbai model", invoke(IN, f"arn:aws:bedrock:ap-south-1::foundation-model/{M}", "ap-south-1"), True),
    ("india profile -> Hyderabad model", invoke(IN, f"arn:aws:bedrock:ap-south-2::foundation-model/{M}", "ap-south-2"), True),
    ("global profile (region unspecified)", invoke(GLB, f"arn:aws:bedrock:::foundation-model/{M}", "unspecified"), False),
    ("global profile -> destination us-east-1", invoke(GLB, f"arn:aws:bedrock:us-east-1::foundation-model/{M}", "us-east-1"), False),
    ("apac profile -> Singapore", invoke(APAC, "arn:aws:bedrock:ap-southeast-1::foundation-model/amazon.nova-lite-v1:0", "ap-southeast-1"), False),
    ("india profile but routed to us-east-1", invoke(IN, f"arn:aws:bedrock:us-east-1::foundation-model/{M}", "us-east-1"), False),
    ("in-Region open model, no profile", None, True),
]
fails = 0
for name, res, want in cases:
    if res is None:  # direct model call: only the model resource is evaluated, no profile key
        arn = "arn:aws:bedrock:ap-south-1::foundation-model/qwen.qwen3-next-80b"
        ctx = {"aws:RequestedRegion": "ap-south-1", "aws:PrincipalARN": "arn:aws:iam::1:role/CrmAiGateway"}
        res = (allowed(IAM, A, arn, ctx) and not denied(SCP, A, ctx, arn), denied(SCP, A, ctx, arn))
    ok, why = res
    status = "OK " if ok == want else "BAD"
    fails += ok != want
    print(f"{status} allowed={ok!s:5} want={want!s:5} {name} {('denied by ' + ','.join(why)) if why else ''}")

# SCP only: other services and Regions
sc = [
    ("list models in us-east-1", denied(SCP, "bedrock:ListFoundationModels", {"aws:RequestedRegion": "us-east-1", "aws:PrincipalARN": "arn:aws:iam::1:role/x"}), True),
    ("EC2 in us-east-1", denied(SCP, "ec2:RunInstances", {"aws:RequestedRegion": "us-east-1", "aws:PrincipalARN": "arn:aws:iam::1:role/x"}), True),
    ("IAM global service", denied(SCP, "iam:CreateRole", {"aws:RequestedRegion": "us-east-1", "aws:PrincipalARN": "arn:aws:iam::1:role/x"}), False),
    ("EC2 in Mumbai", denied(SCP, "ec2:RunInstances", {"aws:RequestedRegion": "ap-south-1", "aws:PrincipalARN": "arn:aws:iam::1:role/x"}), False),
    ("break-glass role in us-east-1", denied(SCP, "ec2:RunInstances", {"aws:RequestedRegion": "us-east-1", "aws:PrincipalARN": "arn:aws:iam::1:role/CrmBreakGlassAdmin"}), False),
]
for name, d, want in sc:
    bad = bool(d) != want; fails += bad
    print(("BAD" if bad else "OK ") + f"  SCP denies={bool(d)!s:5} want={want!s:5} {name} {d}")
print("POLICY LOGIC TEST", "FAILED" if fails else "OK")
sys.exit(1 if fails else 0)
```
