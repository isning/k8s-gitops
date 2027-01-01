# Cilium - Pod network

To use cilium as the network plugin, you have to install it via helm first:

```bash
# To get all nodes ready, cilium(network plugin) has to be installed first.
helm repo add cilium https://helm.cilium.io/
helm search repo cilium/cilium -l | head
# According to https://docs.cilium.io/en/latest/network/servicemesh/istio/
# We need to install cilium with the following options:
helm upgrade -i cilium cilium/cilium --version 1.17.4 --namespace kube-system \
  --set cni.exclusive=false --set socketLB.hostNamespaceOnly=true \
  --set ipv6.enabled=true --set enableIPv6Masquerade=true --set l7Proxy=false
```

And then you can deploy fluxcd and use it to manage cilium's configs.


## Known issues

### 1. Cilium has issues with KubeVirt on K3s

If you disable k3s's defalut network plugin `flannel` and use `cilium` instead,
you may encounter some issues with KubeVirt:

1. multus CNI plugin will failed to start.
1. kubevirt's virt-handler will complain about `failed to configure vmi network: setup failed, err: pod link (pod6b4853bd4f2) is missing`.

So do not use `cilium` as the network plugin on K3s if you want to use KubeVirt.


## Istio ambient with BPF masquerading

With `netkit-l2`, BPF masquerading and BPF host routing enabled, every node must
keep `169.254.7.127/32` on loopback so replies to Istio ambient kubelet probes
remain local. Without it, database health checks can time out even while
PostgreSQL accepts local connections. Declare this in the node NixOS configuration:

```nix
networking.interfaces.lo.ipv4.addresses = [
  { address = "169.254.7.127"; prefixLength = 32; }
];
```

Verify with `ip route get 169.254.7.127`; the result must use the local table and
`lo`. A runtime `ip address replace 169.254.7.127/32 dev lo` repairs the route only
until the node network configuration is reapplied or the node reboots.

References: https://github.com/cilium/cilium/issues/36022 and
https://github.com/the-ccsn/k8s-gitops/blob/main/infra/pre-controllers/overlays/kubevirt-cluster-319/cilium/values.yaml.
