# Registry drift check (`scripts/registry-audit.mjs`)

Read-only drift check for everything an owner publishes on crates.io, npm, JSR
and PyPI: it compares each package's registry metadata with the repository the
package lives in today and exits 1 on any error.

```
node scripts/registry-audit.mjs            # table
node scripts/registry-audit.mjs --json     # machine-readable
```

Settings (environment, required): `REGISTRY_AUDIT_CRATES_USER_ID` (numeric
crates.io user id), `REGISTRY_AUDIT_NPM_MAINTAINER`, `REGISTRY_AUDIT_SCOPE` (the
npm/JSR publishing scope), `REGISTRY_AUDIT_GITHUB_USER` (personal account listed
besides its organizations), `REGISTRY_AUDIT_CONTACT` (contact for the
User-Agent). Optional: `REGISTRY_AUDIT_RESERVED` (comma separated name
reservations without a source), `CRATES_TOKEN` (adds the crates.io
trusted-publisher rule check). Needs `gh` logged in. It never writes anything.

| Code | Meaning | Fix |
|---|---|---|
| `LINK_DEAD` | Latest release links to a repository that no longer exists | Publish a new release from the current home |
| `LINK_MOVED` | Latest release links to a transferred repository (redirects) | Next release |
| `NO_LINK` | Latest release has no repository URL | Add `repository` to the manifest, next release |
| `VERSION_DRIFT` | Registries carry different versions of one package | Release all registries from one tag |
| `CI_RULE_STALE` | crates.io trusted-publisher rule names another repository | Rewrite the rule (crates.io API) |
| `NO_CI_RULE` | crates.io package has no trusted-publisher rule | Add one when its release workflow exists |
| `JSR_UNLINKED` | JSR package is not linked to a GitHub repository | `PATCH api.jsr.io/scopes/<scope>/packages/<name>` |
| `UNREADABLE` | JSR package metadata could not be fetched | Retry later |
| `SCOPE` | npm package outside the scope | Policy decision |
| `NO_HOME` / `TWO_HOMES` | No live repository, or the name exists in two organizations | Investigate |

npm and PyPI trusted-publisher rules cannot be read with a publish token, so
they are not checked.

A Node script kept as it is; a cqlt rule in Rust is a separate step.
