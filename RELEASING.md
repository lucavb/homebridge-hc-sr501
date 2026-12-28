# Release policy

The release workflow runs semantic-release after the quality checks and unit tests on pushes to `main`. It also supports manual dispatch. Pushing an eligible commit to `main` can publish to npm without a further approval step.

Renovate labels direct npm `dependencies` and `optionalDependencies` updates as `fix(deps)`, which triggers a patch release. Routine non-major runtime updates are grouped when Renovate sees them together; security alerts are excluded from this group. Major updates remain subject to the existing manual-review rule.

Development-only dependency and lockfile changes should use `chore(deps)` or `build(deps)`, which do not trigger a release. Semantic-release reads commit messages, not the changed dependency types: a development-only change labeled `fix(deps)` will trigger a patch release. Existing Renovate branches may need their titles or commits updated after a policy change.

Use conventional-commit breaking markers (`!` or a `BREAKING CHANGE:` footer) when a change breaks this plugin's public contract. A major update to an upstream dependency does not automatically mean the plugin needs a major release; assess its impact during review.

The existing release workflow does not serialize concurrent runs. Closely spaced pushes to `main` can therefore lead to competing release attempts; monitor the release runs if multiple pushes overlap.
