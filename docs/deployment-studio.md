# Deployment Studio

Deployment Studio is the dashboard path for importing, configuring, deploying and watching applications on a Fleet. It reuses the existing GitHub App, scheduler, encrypted secret store, BuildKit pipeline, ingress and `fleet.yaml` apply path.

## Create a project

1. Open **Studio** and choose **New project**.
2. Import a GitHub repository, deploy an image, convert Compose, start from a template, or continue a CLI project.
3. For GitHub, connect the existing App if needed, pick a repository and branch, then inspect.
4. Review the detected framework, generated `fleet.yaml`, and any generated Dockerfile. Fleet does not commit those files unless you do that yourself.
5. Confirm the production deploy. Existing CLI deploys and manifests keep working.

Inspection checks out the authorized commit on the control plane and runs the same deterministic detection rules as `fleet init`. Existing Dockerfiles and `fleet.yaml` win over generated defaults. Health paths are emitted only when the framework is known to answer there.

## Secrets

The dashboard can write a secret through the existing encrypted store. Values are never returned by the API, never placed in browser storage, and take effect on the next deploy.

## Environments and previews

Every Studio project gets a `production` environment. Additional environments can be created without copying production secrets.

Pull request previews are off until enabled on the connected repository. When enabled:

- Open, update or reopen deploys the exact head SHA into an isolated `project-pr-N` project.
- Production secrets and volumes are not copied.
- Forked pull requests are refused.
- Closing the pull request removes the preview services.

Preview limits default to 3 concurrent previews per repository.

## What Studio does not claim

- Canary traffic shifting is not exposed. Fleet does not currently weight public routing.
- Dragging a topology node does not move a workload.
- Zero-downtime is not advertised for pinned or volume-backed services.
- Generated files are not pushed to GitHub automatically.

## Rollback

Studio uses the existing rollback endpoint: a previous healthy image is redeployed as a new observable release. Historical deployment rows are not rewritten.
