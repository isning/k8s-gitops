# Harbor

Harbor is deployed by the HelmRelease in this directory.

## Credentials and OIDC

The bootstrap admin username is `admin`. Its password comes from the SOPS-managed
`harbor-admin-auth` Secret, key `HARBOR_ADMIN_PASSWORD`; do not assume a default
password. Crossplane uses the separate `harbor-management` credentials.

OIDC uses the application-owned Logto resources in `identity/`. The generated
`harbor-managed-oidc` Secret supplies client credentials through `core.extraEnvVars`
and `CONFIG_OVERWRITE_JSON`. Preserve this configuration in Git rather than
overwriting it in the Harbor UI. Existing `harbor:admin` group mapping is retained.

## Project maintainers

The non-default Logto role `harbor:maintainer` maps to Maintainer access on the
seven existing proxy-cache projects. No users are automatically assigned the role.
Assign it explicitly in Logto, then sign in again to refresh the role claim.
Proxy-cache projects retain Harbor's native restrictions on manual pushes.

`managed-resources/project-access.yaml` declares the shared OIDC Group and its
MemberGroups using the namespaced `isning-harbor` ProviderConfig. Memberships
resolve the project ID and keep `groupName` explicit, avoiding overlapping
reference ownership of both fields. They retry until the group and project exist.
Resources omit Delete from managementPolicies so removing a declaration does not
automatically delete the external group or membership.

For a new project, add an explicit MemberGroup declaration. These changes do not
remove the existing administrator mapping or change project-creation policy.

## Resource budgets

Crossplane runtime requests and CPU limits are declared in its provider directory.
New memory limits are deferred until whitefox usage can be measured. Existing
application memory limits remain unchanged.

Adapted from CCSN commits fdd5f57, dd024bc and 1df79fb.
