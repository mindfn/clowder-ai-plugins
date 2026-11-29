# alpha.140 review scope

Base: `628222bb5c2faf2a6dae6a980b10e6567816c4c2` (alpha.139). Includes the existing independent version registration and explicit-seed continuation fixes.

## Explicit adoption

`promote` for a non-candidate proposed version now identifies a tested arm using `version/cycle/group/note`. With no selector it uses the latest candidate cycle and requires a single candidate arm. An explicit selector must itself have attributable keep evidence; an ambiguous same-version multi-arm keep cannot borrow another cycle's verdict. A later negative conclusion still vetoes older evidence.

Adoption derives a new confirmed child with `{...source.vars, ...group.vars}` and stores `promotedFrom` (source version, cycle, group, evidence strength). The historical source version remains unchanged. Every planned group/seed must have successful evidence-bearing runs, the selected arm's scalar guards must pass, and all available parameter snapshots must match the adopted configuration under the recorded cycle plan. Conflicting cycle overrides cannot erase the adopted treatment. Legacy missing snapshots use explicitly weaker plan evidence. Manual adoption does not require absent scenario-specific slice tables; automatic tier rules are unchanged.

Read-only production snapshot replay (root revision 14440): `promote(v22, cycle=27, group="gateway-weighted-8c2i")` derived v23 from v22, preserving gateway least_inflight, instances_per_card=2 and the remaining group variables. The subsequent control variables exactly matched the adopted configuration; original v22 stayed proposed. C27 has no parameter snapshot, so provenance records `evidence="plan"`. Both C24 arms returned 409 without any in-memory mutation because their keep verdict is ambiguous. The production root revision was unchanged. The concrete derived ID depends on versions present at execution; callers must use the returned currentVersion. No live action, message or installation was performed.

Review follow-up source: `0001795974484382-000366-a9216adf`. P1 and P2 are implemented. The non-direction decision labeling and missing-slice automatic-tier limitations (P3) are recorded in GAPS; this increment does not change them.

## Hypothesis flow

New direction records retain their source cycle, explicit baseline and single known parent hypothesis. Decision records identify selected versus declined directions without rewriting old cycle associations. Chosen direction versions inherit the hypothesis. `same` keeps the existing question; Step 5 preserves the successor plan's explicit associations, falling back to the latest decision only when absent. Explicit `hypothesisIds: []` unlinks the new plan.

An explicitly typed direction starts its own version request even when a candidate exists; the old candidate returns to proposed status. Legacy untyped decisions retain their existing candidate-confirmation behavior. Late analysis directions receive the already-made decision's disposition when collected.

The independent Hypotheses view groups compact summaries, limits summary links to three recent versions/cycles, and puts full provenance, validation history and notes in details. Versions and cycle details link back by hypothesis title. The existing PDL components are used; no Host or custom-component changes. Historical missing associations stay unlinked.

## Verification

Review follow-up validation: typecheck, build, diff check, full **261/261** tests and `npm pack --dry-run` (35 files, alpha.140, including dist/promotion.js) passed. Regressions assert derived default/control variables, original-version preservation, ambiguous same-version arms, later vetoes, failed or missing peer runs, missing/failed scalar guards, invalid/mismatched parameter snapshots, canonical key ordering, and conflicting cycle overrides. Logs: `/tmp/rsi140-full.log`, `/tmp/rsi140-adoption-replay.log`.

New tests cover explicit adoption permission/evidence/vetoes, selection and ancestry, Step 5 inheritance and explicit unlinking, typed-direction branching, bidirectional view navigation and historical non-mutation. Existing tests cover alpha.139 continuity and the execution/evidence boundaries.

Isolated browser rendering used the package's actual PDL, i18n and view model with the shared PDL renderer: list/detail, version/cycle reverse links, and 390px viewport. No browser errors or horizontal overflow. This is not a live Host installation test. Current review screenshots and logs are under `/tmp/rsi140-*` in the shared workspace.

Release requires independent review and the existing idle-window installation workflow. No installation is authorized by this review note.
