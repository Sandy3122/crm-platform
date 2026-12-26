mock_provider "aws" {}

variables {
  name_prefix           = "crm-np"
  environment           = "nonproduction"
  account_id            = "111111111111"
  github_subject_prefix = "repo:example-owner@123/example-repo@456"
  state_bucket_name     = "crm-np-terraform-state-111111111111"
  state_kms_key_arn     = "arn:aws:kms:ap-south-1:111111111111:key/state"
}

run "only_the_protected_environment_of_this_repository" {
  command = plan

  assert {
    condition = alltrue([
      for r in aws_iam_role.github : alltrue([
        for s in jsondecode(r.assume_role_policy).Statement :
        s.Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:example-owner@123/example-repo@456:environment:nonproduction"
        && s.Condition.StringEquals["token.actions.githubusercontent.com:aud"] == "sts.amazonaws.com"
      ])
    ])
    error_message = "A role can be taken by a job outside the protected environment."
  }
  assert {
    condition = alltrue(flatten([
      for r in aws_iam_role.github : [
        for ref in flatten([jsondecode(r.assume_role_policy).Statement[0].Condition.StringLike["token.actions.githubusercontent.com:ref"]]) :
        startswith(ref, "refs/tags/release/") || ref == "refs/heads/main"
      ]
    ]))
    error_message = "A pull request could take a role."
  }
  assert {
    condition = alltrue([
      for name in ["push", "deploy"] :
      jsondecode(aws_iam_role.github[name].assume_role_policy).Statement[0].Condition.StringLike["token.actions.githubusercontent.com:ref"] == ["refs/tags/release/*"]
    ])
    error_message = "Something other than a release tag can push or deploy."
  }
  # pull_request_target and workflow_run run on main, so the ref alone does not keep them out
  assert {
    condition = {
      for name, r in aws_iam_role.github : name =>
      one(jsondecode(r.assume_role_policy).Statement[0].Condition.StringLike["token.actions.githubusercontent.com:job_workflow_ref"])
      } == {
      push   = "example-owner/example-repo/.github/workflows/release-push.yml@refs/tags/release/*"
      deploy = "example-owner/example-repo/.github/workflows/release-deploy.yml@refs/tags/release/*"
      plan   = "example-owner/example-repo/.github/workflows/infra-plan.yml@refs/heads/main"
    }
    error_message = "A role is not tied to its own workflow file."
  }
}

run "rights_are_narrow" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for p in aws_iam_role_policy.github : [
        for s in jsondecode(p.policy).Statement : !anytrue([for a in flatten([s.Action]) : endswith(a, ":*") || a == "*"]) if s.Effect == "Allow"
      ]
    ]))
    error_message = "A role may do everything in a service."
  }
  # ops and bootstrap are started by a person, never by GitHub
  assert {
    condition     = length(regexall("crm-np[-/](ops|bootstrap)", aws_iam_role_policy.github["deploy"].policy)) == 0
    error_message = "The deploy role reaches the ops or bootstrap task, their roles or their log."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.github["deploy"].policy).Statement :
      flatten([s.Resource]) == ["arn:aws:ecs:ap-south-1:111111111111:task-definition/crm-np-migrate:*"] if s.Effect == "Allow" && contains(s.Action, "ecs:RunTask")
    ])
    error_message = "The deploy role can start another task than the migration."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.github["deploy"].policy).Statement :
      s.Condition.ArnLike["ecs:task-definition"] == "arn:aws:ecs:ap-south-1:111111111111:task-definition/${element(split("/", s.Resource), 2)}:*"
      if s.Effect == "Allow" && contains(s.Action, "ecs:UpdateService")
    ])
    error_message = "The deploy role can put another task into a service."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.github["deploy"].policy).Statement :
      s.Effect == "Deny" || !contains(flatten([s.Resource]), "*")
    ])
    error_message = "The deploy role may change something on every resource."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.github["deploy"].policy).Statement :
      s.Condition.StringEquals["iam:PassedToService"] == "ecs-tasks.amazonaws.com" if contains(s.Action, "iam:PassRole")
    ])
    error_message = "The deploy role can hand a role to another service."
  }
  # both carry ReadOnlyAccess, so the refusal of secrets has to be there
  assert {
    condition = alltrue([
      for name in ["deploy", "plan"] : anytrue([
        for s in jsondecode(aws_iam_role_policy.github[name].policy).Statement :
        s.Effect == "Deny" && contains(s.Action, "secretsmanager:GetSecretValue") && try(s.Resource, "") == "*"
      ])
    ])
    error_message = "A role from GitHub can read secrets."
  }
  assert {
    condition = alltrue([
      for name in ["deploy", "plan"] : anytrue([
        for s in jsondecode(aws_iam_role_policy.github[name].policy).Statement :
        s.Effect == "Deny" && try(s.Resource, "") == "*" && length(setsubtract([
          "ses:ListSuppressedDestinations", "ses:GetSuppressedDestination", "sns:ListSubscriptions", "sns:ListSubscriptionsByTopic"
        ], s.Action)) == 0
      ])
    ])
    error_message = "A role from GitHub can list addresses of people."
  }
  assert {
    condition = alltrue([
      for name in ["deploy", "plan"] : one([
        for s in jsondecode(aws_iam_role_policy.github[name].policy).Statement : s.NotResource
        if s.Effect == "Deny" && contains(s.Action, "logs:GetLogEvents")
      ]) == "arn:aws:logs:ap-south-1:111111111111:log-group:/crm-np/migrate:log-stream:*"
    ])
    error_message = "A role from GitHub can read another log than the one of the migration."
  }
}

run "wildcard_repository_is_refused" {
  command = plan
  variables {
    github_subject_prefix = "repo:example-owner/*"
  }
  expect_failures = [var.github_subject_prefix]
}

run "branch_deployment_is_refused" {
  command = plan
  variables {
    release_refs = ["refs/heads/main"]
  }
  expect_failures = [var.release_refs]
}
