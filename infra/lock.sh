#!/bin/sh
# Writes .terraform.lock.hcl of every environment: the provider's checksums for the three platforms we use. Needed only after a
# change of the provider version. Reads registry.terraform.io; no AWS account, no credential.
set -eu
cd "$(dirname "$0")"
TF_IMAGE=$(sed -n "s/^TF_IMAGE='\(.*\)'/\1/p" check.sh)
docker run --rm -v "$PWD:/src" --entrypoint sh "$TF_IMAGE" -ec '
  mkdir /work; cp -R /src/modules /src/envs /work/; first=""
  for d in /work/envs/*; do
    name=$(basename "$d"); cd "$d"; rm -rf .terraform .terraform.lock.hcl
    if [ -z "$first" ]; then
      terraform get >/dev/null
      terraform providers lock -platform=linux_arm64 -platform=linux_amd64 -platform=darwin_arm64
      first=$d
    else cp "$first/.terraform.lock.hcl" .; fi
    cp .terraform.lock.hcl "/src/envs/$name/"
  done'
