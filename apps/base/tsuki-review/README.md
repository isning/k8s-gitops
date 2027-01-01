# Tsuki Review

Flux reconciles this directory independently in namespace `ocr`. Keep it outside
the prod overlay so Flux does not substitute JavaScript template expressions.
The manifests and Node scripts adapt [ocr-bridge 0.5.1](https://github.com/hybridindie/ocr-bridge/tree/6f963eb136144263bf5529e685bf7473766c3119)
under the included MIT license. The receiver runs on Node 24. The pinned Job
image provides OpenCodeReview 1.14.3 and loads our poster via OCR_POSTER.

The private tsukiassistant GitHub App sends pull_request and issue_comment
events to https://ocr.isning.moe/webhook. Install it on selected isning repos.
Flux decrypts the two SOPS-encrypted Secrets using flux-system/sops-age.
Edit the encrypted manifests with sops and restart the receiver after rotation.
Per-Job installation tokens are ephemeral and stay out of Git.

- ocr-app — app-id, webhook-secret, private-key.pem
- ocr-llm — token and model for the Magpie gateway

Human same-repo PRs trigger on open, reopen, ready for review and synchronize.
The owner can comment `/tsuki-review` with optional instructions. Adding the
`tsuki-review` label as a writer requests one full review, including on forks.
Remove and re-add the label to repeat. No coding tasks or merges are performed.
Each Job receives a repository-scoped token through a Job-owned Secret.
Review context is sent through Magpie to the configured upstream model.

The bot posts a native COMMENT review with inline suggestions for matching
source ranges. A signed webhook returning 202 only means it was accepted.
Check receiver logs and Job status for completion. Run locally with:

    node --test apps/base/tsuki-review/*.test.mjs
    kubectl kustomize apps/base/tsuki-review > /dev/null
