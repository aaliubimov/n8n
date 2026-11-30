# Compare Datasets review guide

Both comparisons follow branch names. GitHub calculates the file changes from the common ancestor. The tested base for these patches was `2ce259f4`. The figures below describe the tested revision; the links open the current diffs.

| Change | Compare | Scope at verification |
|---|---|---|
| Route a fuzzy match with a one-sided non-empty field to Different in either input order ([n8n issue #45637](https://github.com/n8n-io/n8n/issues/45637)) | [Fork master → fuzzy-order branch](https://github.com/aaliubimov/n8n/compare/master...codex/compare-datasets-fuzzy-order) | One commit, three files, +220/−7 |
| Report nested fields selected by `skipFields` on the owning input ([n8n issue #45808](https://github.com/n8n-io/n8n/issues/45808)) | [Fuzzy-order branch → nested-exclusions branch](https://github.com/aaliubimov/n8n/compare/codex/compare-datasets-fuzzy-order...codex/compare-datasets-nested-exclusions) | One additional commit, two files, +498/−11 |

The first branch is `codex/compare-datasets-fuzzy-order`. The second, `codex/compare-datasets-nested-exclusions`, starts at the tip of the first. Comparing the second branch directly with master includes both changes. Once the routing fix is merged upstream, rebase the second change on the updated master before submitting it separately.

## Files and checks

| Layer | Repository-relative path | Added | Removed |
|---|---|---:|---:|
| Routing | `packages/nodes-base/nodes/CompareDatasets/GenericFunctions.ts` | 80 | 6 |
| Routing | `packages/nodes-base/nodes/CompareDatasets/test/fixtures/fuzzy-status.workflow.json` | 95 | 0 |
| Routing | `packages/nodes-base/nodes/CompareDatasets/test/node/CompareDatasets.test.ts` | 45 | 1 |
| Reporting | `packages/nodes-base/nodes/CompareDatasets/GenericFunctions.ts` | 217 | 11 |
| Reporting | `packages/nodes-base/nodes/CompareDatasets/test/node/nested-exclusions.test.ts` | 281 | 0 |

The routing revision passed 16 Compare Datasets tests, including eight new workflow cases. With those tests on the original base, three failed. The reporting revision passed all 26 tests, including six new function tests and four direct two-node workflow tests. All ten reporting tests failed on the routing revision before the reporting fix.

Each revision passed the package build and TypeScript checks. Biome checked formatting on the changed TypeScript and JSON files. Oxlint and ESLint checked the changed TypeScript files without applying fixes. Verification covered the package and changed files; repository-wide CI remains outstanding.
