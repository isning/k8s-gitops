# Crossplane providers

Logto is pinned to the v0.2.0 multi-platform package index. Its OCI source
revision is `3712faee423bec14debee56580c22cef28bf92c8`, matching the upstream
v0.2.0 tag; the package contains linux/amd64 and linux/arm64 manifests.

Compared with v0.1.0, upstream adds cluster-scoped and namespaced
`UserConsentScopes` APIs and updates its toolchain/network dependencies. Existing
CRD files are unchanged in the source comparison. Current Application, Secret,
Role and ProviderConfig declarations are retained, as is runtimeConfigRef.
No Cloudflare Access application, consent scope or user assignment is introduced.

After deployment, check Provider/ProviderRevision health, confirm the new
UserConsentScopes CRDs are established, and verify existing Logto resources
remain Synced/Ready. Source compatibility and manifest rendering are checked
locally; live reconciliation is a separate deployment check.

Source comparison:
https://github.com/the-ccsn/provider-upjet-logto/compare/v0.1.0...v0.2.0
GitOps adaptation: the-ccsn/k8s-gitops commit ca67b5556c2f07b1ee10eaa912773ed8c0cc8e1d.
