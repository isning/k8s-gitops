# Tsuki Review (Webhook Dispatcher)

Flux reconciles this directory independently in namespace `ocr`. Keep it outside
the prod overlay so Flux does not substitute JavaScript template expressions.
The lightweight Node 24 receiver verifies GitHub App webhook signatures, opens
an `in_progress` GitHub Check Run (`Tsuki Review`) on the target PR, and triggers
the central public GitHub Actions workflow in `isning/tsuki-review` via an
AES-256-GCM encrypted `workflow_dispatch` envelope.

Running repository checkout and OpenCodeReview on GitHub-hosted Actions runners
avoids pulling repositories or heavy review images into the cluster, while
encrypting the dispatch envelope ensures public Actions logs never expose
private repository names, PR metadata, commit SHAs, or review instructions.

## GitHub App (`tsukiassistant`) Configuration

- Webhook URL: `https://ocr.isning.moe/webhook`
- Subscribed events: `Pull request`, `Issue comment`
- Repository permissions:
  - `Contents`: Read-only
  - `Pull requests`: Read and write
  - `Issues`: Read and write
  - `Checks`: Read and write (degrades gracefully if not yet accepted)
  - `Actions`: Read and write (required to trigger `workflow_dispatch` on `isning/tsuki-review`)
- Install on `isning/tsuki-review` plus any public or private `isning/*`
  repositories you want reviewed.

## Triggers

- Human same-repo PRs: `opened`, `reopened`, `ready_for_review`, `synchronize`
- Manual comment by `isning`: `/tsuki-review [optional instructions]`
- Manual label by a repo writer: `tsuki-review` (including fork PRs)

## Local Verification

    node --test apps/base/tsuki-review/*.test.mjs
    kubectl kustomize apps/base/tsuki-review > /dev/null
