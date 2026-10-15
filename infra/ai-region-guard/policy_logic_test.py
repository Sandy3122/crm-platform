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
