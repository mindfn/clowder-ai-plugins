# alpha.140 review scope

Base: `628222bb5c2faf2a6dae6a980b10e6567816c4c2` (alpha.139). Includes the existing independent version registration and explicit-seed continuation fixes.

## Explicit adoption

`promote` accepts a non-candidate `proposed` version only with an explicit note and completed real `keep` evidence after its latest negative conclusion. Each qualifying arm must cover every planned seed with successful, evidence-bearing runs. A version used only as another candidate's control cannot borrow the candidate's verdict; multi-candidate cycles need a positive arm-level comparison. Aborted/partial/environment-failed cycles cannot qualify. Owner/manager authorization, busy-state checks, automatic promotion and configured candidate-tier gates remain in place.

A read-only production snapshot replay (root revision 14431) found eligible v22 evidence in C24 and C27. In-memory `act(promote)` returned previous=v16/currentVersion=v22/status=confirmed. The production root revision was unchanged; no live action, message or installation was performed.

## Hypothesis flow

New direction records retain their source cycle, explicit baseline and single known parent hypothesis. Decision records identify selected versus declined directions without rewriting old cycle associations. Chosen direction versions inherit the hypothesis. `same` keeps the existing question; Step 5 preserves the successor plan's explicit associations, falling back to the latest decision only when absent. Explicit `hypothesisIds: []` unlinks the new plan.

An explicitly typed direction starts its own version request even when a candidate exists; the old candidate returns to proposed status. Legacy untyped decisions retain their existing candidate-confirmation behavior. Late analysis directions receive the already-made decision's disposition when collected.

The independent Hypotheses view groups compact summaries, limits summary links to three recent versions/cycles, and puts full provenance, validation history and notes in details. Versions and cycle details link back by hypothesis title. The existing PDL components are used; no Host or custom-component changes. Historical missing associations stay unlinked.

## Verification

New tests cover explicit adoption permission/evidence/vetoes, selection and ancestry, Step 5 inheritance and explicit unlinking, typed-direction branching, bidirectional view navigation and historical non-mutation. Existing tests cover alpha.139 continuity and the execution/evidence boundaries.

Isolated browser rendering used the package's actual PDL, i18n and view model with the shared PDL renderer: list/detail, version/cycle reverse links, and 390px viewport. No browser errors or horizontal overflow. This is not a live Host installation test. Current review screenshots and logs are under `/tmp/rsi140-*` in the shared workspace.

Release requires independent review and the existing idle-window installation workflow. No installation is authorized by this review note.
