# Editorial QA fixes — prompt history

## Prompt 4.8.9 (2026-12-28, #174)

Bob, Jiwa and Homeassistant Espscreen turned the 4.8.7 handoff exercise into an
end-to-end live release by an outside contributor, without evidence of a ready
operator with release access. The next step now starts with one exercised seam
the current maintainer can run without publishing or granting permissions (for
example, building one unpublished artifact or triaging one reproducible issue).
Record a blocker or pass signal. A second operator can repeat the seam with
existing access; until they do, a rehearsal does not establish shared ownership.
This changes the prompt only, not release permissions, validators, or call count.

## Prompt 4.8.8 / recommendation advisory 1.8.0 (2026-12-14)

Issue #171 found two Prompt 4.8.7 reviews turning adoption uncertainty into product
telemetry or a documentation-site funnel. One recommendation did so even while naming the
project's explicit no-analytics stance; the other used page visits as a proxy for successful
third-party replication of a hardware mod.

Prompt 4.8.8 makes telemetry a project-specific option rather than the default. It preserves
explicit privacy, local-first and no-analytics constraints, and asks first for a bounded manual
pilot, third-party reproduction, issue template or existing support-channel checklist that
observes the actual success or failure. In-product measurement remains available when the
collected evidence shows the project already accepts it and it directly measures the concern.

`RECOMMENDATION_ADOPTION_MEASUREMENT_PROXY` records the two narrow lexical regressions as an
advisory warning: adding measurement while naming a no-analytics constraint, or using page
traffic as a proxy for replication. It does not block publication, rewrite a recommendation,
ban analytics, add a model call or retry, or change the rubric, scores, selection,
response-first contract, or existing repair bounds. Archived articles retain their original
contract; the new prompt applies to subsequent routine generation.

## Prompt 4.8.7 / validator 3.8.0 (2026-11-23)

Issue #139 recurred in Prompt 4.8.6 articles when single-person stewardship or issue-triage
concerns were answered by a contribution guide, triage protocol, rotation, or release
automation alone. Those artifacts can reduce toil, but do not show that another person can
actually complete the work.

Prompt 4.8.7 asks for one bounded handoff exercise through the existing repository process:
another contributor completes one release, triage, review, or maintenance task, and the
result records success, failure, or the point where the primary maintainer is still required.
`RECOMMENDATION_STEWARDSHIP_WITHOUT_HANDOFF` records the lexical pattern as an advisory
warning. It does not block publication, rewrite a recommendation, add a model call, or change
the rubric, scores, selection, repair bounds, or response-first contract. Archived 4.8.6
articles retain their original contract; the new rule starts with routine 4.8.7 generation.

## Prompt 4.8.1 / validator 3.8.0 (2026-09-13)

Issues #139 and #144 exposed two omissions in the 4.8.0 self-check.

- A specification or guide could answer a compatibility, dependency, or traction concern
  without checking whether the underlying problem changed. The prompt now asks for a
  versioned fixture, executable contract test/matrix, integration prototype, or adoption
  measurement as appropriate. Missing documentation remains a legitimate document-only fix.
  `RECOMMENDATION_DOCUMENT_WITHOUT_VALIDATION` is an advisory from 4.8.1 onward. The
  distilled Shepherdr Sarah/Marcus regression fixtures include two distinct corrected steps.
- Source snapshot numbers were shown to the writer but not carried into persisted editorial
  validation. Daily generation, manual validation, shadow validation, and existing intensity
  revalidation now pass the saved collection snapshot. Numeric star/fork mentions, including
  word numbers, are compared across every public text field. Each mismatching occurrence
  produces `METADATA_NUMBER_MISMATCH` with its field and character offset.

Both are warnings, never publication gates or new retry targets. The lexical checks are
advisory: they cannot prove semantic improvement or tell a current repository count from
all historical, competitor, or hypothetical mentions. They do not rewrite prose, scores,
human-edit provenance, or raw responses. Qualitative claims such as low traction and
near-zero attention remain available. No live metadata is fetched for validation.

The patch enables 4.8.1 for the next routine generation. It does not edit archived articles.
Prompt 4.8.0 retains its prior text for shadow comparisons. No rubric, selection, scoring,
LLM-call count, intensity-repair bounds, or publication behavior changes.
