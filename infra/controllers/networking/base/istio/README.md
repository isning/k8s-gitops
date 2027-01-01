# Istio Service Mesh

Helm Charts:

- https://github.com/istio/istio/tree/1.31.3/manifests/charts

## NOTES

1. All
   [Platform-Specific Prerequisites - Istio Ambient Mode Docs](https://istio.io/latest/docs/ambient/install/platform-prerequisites/)
   should be met before installing Istio. so you have to install the prerequisites in
   `/infra/pre-controllers/`!


## Version alignment and upgrade order

All four official GHCR charts and the pilot, CNI, ztunnel and proxy images use
Istio 1.31.3. No CCSN-specific ztunnel or native Envoy module is installed.
Flux dependencies enforce base → istiod → CNI → ztunnel. Gateway proxies must
also roll to the new proxy version; inspect their images after reconciliation.

Keep the Cilium `netkit-l2`/BPF masquerade settings and node loopback probe
address described in the Cilium README. Validate database readiness and OIDC
after any CNI or ztunnel rollout.

Gateway-specific Telemetry enables JSON access logs, including local failures,
for infra-gateway and the prod/staging default gateways only. URLs omit query
strings; cookies, authorization headers and OAuth tokens are not logged.
No tracing collector or mesh-wide access logging is introduced.

Adapted from the-ccsn/k8s-gitops commits f689df4, 73d3d45 and 6ac01d3.
Official upgrade guide: https://istio.io/latest/docs/ambient/upgrade/helm/.
