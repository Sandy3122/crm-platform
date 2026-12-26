#!/bin/sh
# Checks the Terraform files. No AWS account, no AWS credential, no network: every container runs with --network none.
#   sh infra/check.sh                 everything
#   sh infra/check.sh modules/keys    only the folders named (modules/<name> or envs/<name>)
# Steps: own rules, fmt -check, then per folder (at most 3 at once) init -backend=false, validate, `terraform test` with a mock
# provider, then the policy scan (high and critical findings stop it).
# The first run downloads the AWS provider once into a Docker volume and checks it against the checksum below.
set -eu

TF_IMAGE='hashicorp/terraform:1.17.3@sha256:6d6999dfef9c3b8c2e2b34bd13cd8c5f856b17565933d505c62add4893891a0f'
SCAN_IMAGE='aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
AWS_PROVIDER='6.75.0'
VOLUME='crm-terraform-plugins'

INFRA=$(cd "$(dirname "$0")" && pwd)
cd "$INFRA"
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT INT TERM

if [ $# -gt 0 ]; then TARGETS="$*"; ALL=0; else
  ALL=1; TARGETS=''
  for d in modules/* envs/*; do [ -d "$d" ] && TARGETS="$TARGETS $d"; done
fi
for d in $TARGETS; do
  case "$d" in modules/*|envs/*) ;; *) echo "check.sh: $d is not modules/<name> or envs/<name>"; exit 2 ;; esac
  ls "$d"/*.tf >/dev/null 2>&1 || { echo "check.sh: $d has no .tf file"; exit 2; }
done
bad=0

# --- own rules -------------------------------------------------------------------------------------------------------------
# The repository is public: no account number but the made-up ones, no e-mail address but example ones.
files() { find $TARGETS -type f \( -name '*.tf' -o -name '*.hcl' -o -name '*.example' \) ! -name '.terraform.lock.hcl' ! -path '*/.terraform/*'; }
if files | xargs grep -nE '(^|[^0-9a-fA-F])[0-9]{12}([^0-9a-fA-F]|$)' /dev/null \
  | grep -vE '(000000000000|111111111111|222222222222|333333333333|444444444444|123456789012)'; then
  echo 'FAIL own rule: a 12-digit number that is not one of the made-up account numbers'; bad=1
fi
if files | xargs grep -nE '[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}' /dev/null \
  | grep -vE '@([A-Za-z0-9-]+\.)*example(\.(com|org|net|invalid|test))?([^A-Za-z.]|$)|@[A-Za-z0-9.-]+\.(invalid|test|example)([^A-Za-z]|$)'; then
  echo 'FAIL own rule: an e-mail address that is not an example'; bad=1
fi
# Tests never talk to AWS.
for t in $(find $TARGETS -name '*.tftest.hcl' ! -path '*/.terraform/*'); do
  grep -q 'mock_provider "aws"' "$t" || { echo "FAIL own rule: $t has no mock_provider \"aws\""; bad=1; }
done

# Both environments are the same but for settings.tf.
for f in main.tf variables.tf outputs.tf; do
  cmp -s "envs/nonproduction/$f" "envs/production/$f" || { echo "FAIL own rule: $f differs between nonproduction and production (put the difference in settings.tf)"; bad=1; }
done
# A secret value would stand in the state.
if files | xargs grep -nE 'resource "aws_secretsmanager_secret_version"|resource "aws_iam_access_key"|resource "random_password"' /dev/null; then
  echo 'FAIL own rule: a resource that puts a secret value into the state'; bad=1
fi

# --- the provider, once ----------------------------------------------------------------------------------------------------
docker volume create "$VOLUME" >/dev/null
docker run --rm -v "$VOLUME:/plugins" -e V="$AWS_PROVIDER" --entrypoint sh "$TF_IMAGE" -ec '
  arch=$(uname -m); case "$arch" in aarch64|arm64) arch=arm64 ;; *) arch=amd64 ;; esac
  dir=/plugins/registry.terraform.io/hashicorp/aws/$V/linux_$arch
  # the mark stands outside the folder: a file more in it would change the checksum that the lock files compare
  done=/plugins/.complete-$V-$arch
  [ -f "$done" ] && exit 0
  echo "downloading hashicorp/aws $V (linux_$arch), once"
  rm -rf /plugins/registry.terraform.io; mkdir -p "$dir" /tmp/m; cd /tmp/m
  printf "terraform {\n  required_providers {\n    aws = {\n      source  = \"hashicorp/aws\"\n      version = \"= %s\"\n    }\n  }\n}\n" "$V" > main.tf
  # init checks HashiCorp'"'"'s signature over the checksums and the checksum of the file
  terraform init -input=false -no-color >/dev/null
  cp .terraform/providers/registry.terraform.io/hashicorp/aws/$V/linux_$arch/* "$dir/"
  touch "$done"
'

# --- format ----------------------------------------------------------------------------------------------------------------
for d in $TARGETS; do
  docker run --rm --network none -v "$INFRA:/src:ro" -w /src "$TF_IMAGE" fmt -check -diff -recursive "$d" || { echo "FAIL fmt $d"; bad=1; }
done

# --- init, validate, test: on a copy inside the container, so nothing is written into the repository -----------------------
cat > "$OUT/one.sh" <<'EOS'
d=$1
mkdir /work && cp -R /src/modules /work/ && { [ ! -d /src/envs ] || cp -R /src/envs /work/; }
cat > /tmp/rc <<'RC'
provider_installation {
  filesystem_mirror { path = "/plugins" }
}
disable_checkpoint = true
RC
export TF_CLI_CONFIG_FILE=/tmp/rc TF_IN_AUTOMATION=1
cd "/work/$d"
rm -rf .terraform
ro=''; [ -f .terraform.lock.hcl ] && ro='-lockfile=readonly'
terraform init -backend=false -input=false -no-color $ro >/tmp/init 2>&1 || { cat /tmp/init; echo "init failed"; exit 1; }
terraform validate -no-color || exit 1
if ls tests/*.tftest.hcl >/dev/null 2>&1; then terraform test -no-color || exit 1; else echo 'no tests in this folder'; fi
EOS
cat > "$OUT/run.sh" <<'EOS'
name=$(echo "$1" | tr / -)
if docker run --rm --network none -v "$INFRA:/src:ro" -v "$OUT/one.sh:/one.sh:ro" -v "$VOLUME:/plugins:ro" \
  -e AWS_EC2_METADATA_DISABLED=true --entrypoint sh "$TF_IMAGE" /one.sh "$1" > "$OUT/$name.log" 2>&1
then echo "ok   $1  $(grep -E '^(Success|Failure)!.*(passed|failed)' "$OUT/$name.log" || true)"
else echo "FAIL $1"; touch "$OUT/failed"; sed 's/^/     /' "$OUT/$name.log"; fi
EOS
export INFRA OUT VOLUME TF_IMAGE
printf '%s\n' $TARGETS | xargs -n 1 -P 3 sh "$OUT/run.sh"
[ ! -e "$OUT/failed" ] || bad=1

# --- policy scan: the checks built into the fixed image, no download --------------------------------------------------------
if [ $ALL = 1 ]; then SCAN=. ; else SCAN=$TARGETS; fi
for d in $SCAN; do
  docker run --rm --network none -v "$INFRA:/src:ro" -w /src "$SCAN_IMAGE" config --quiet --skip-check-update --skip-version-check \
    --severity HIGH,CRITICAL --exit-code 1 "$d" || { echo "FAIL policy scan $d"; bad=1; }
done

if [ $bad = 0 ]; then echo 'infra/check.sh: all checks passed'; else echo 'infra/check.sh: FAILED'; exit 1; fi
