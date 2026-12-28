import { describe, it, expect } from 'vitest';
import { collectMetadataConsistencyFindings, repairMetadataConsistency } from '../../src/lib/evaluation/metadata-consistency';
import { adoptionMeasurementProxyConflict, collectEditorialRecommendationFindings, documentsWithoutValidation, documentationValidationContractApplies, externalAdoptionWithoutProof, recommendationEvidenceContractApplies, recommendationFeasibilityContractApplies, recommendationHandoffContractApplies, recommendationPrivacyContractApplies, recommendationRefinementContractApplies, recommendationReturnCheckApplies, stewardshipWithoutHandoff } from '../../src/lib/evaluation/editorial-recommendations';
import { validateContent } from '../../src/lib/generation/validator';
import { Evaluator } from '../../src/lib/evaluation/evaluator';
import { createEditorialFixture } from '../fixtures/refined-review';
import type { GitHubMetadataSnapshot } from '../../src/schemas/evidence';

const snapshot: GitHubMetadataSnapshot = {
  snapshot_id: 'saved-numen-snapshot', fetched_at: '2026-09-09T00:00:00Z',
  repository_full_name: 'example/numen', repository_url: 'https://github.com/example/numen',
  stars: 2, forks: 0, open_issues: 0
};

// Distilled concern/action pairs from the published Shepherdr regression in #139.
const regression = [
  { judge_id: 'sarah', concerns: ['Strong compatibility coupling to a specific Herdr minor version'],
    recommended_next_step: { action: 'Publish a formal compatibility specification' } },
  { judge_id: 'marcus', concerns: ['Full Herdr dependency with low traction and unproven integration demand'],
    recommended_next_step: { action: 'Create a marketing and developer integration guide' } }
];
const corrected = [
  { ...regression[0], recommended_next_step: { action: 'Build versioned socket fixtures and run contract tests for Herdr compatibility; derive the specification from passing results.' } },
  { ...regression[1], recommended_next_step: { action: 'Create one integration prototype for the socket adapter and measure usage before publishing a guide or widening scope.' } }
];

describe('document-only recommendations (#139)', () => {
  it('flags both structural concerns as warnings, with separate actionable corrections', () => {
    const findings = collectEditorialRecommendationFindings({ judges: regression }, '4.8.1');
    const warnings = findings.filter(f => f.code === 'RECOMMENDATION_DOCUMENT_WITHOUT_VALIDATION');
    expect(warnings).toHaveLength(2);
    expect(warnings.every(f => f.severity === 'warning')).toBe(true);
    expect(collectEditorialRecommendationFindings({ judges: corrected }, '4.8.1')).toEqual([]);
  });
  it('leaves old prompt contracts and legitimate missing-doc fixes alone', () => {
    expect(documentationValidationContractApplies('4.8.0')).toBe(false);
    expect(documentationValidationContractApplies('4.9.0')).toBe(true);
    expect(documentationValidationContractApplies(undefined)).toBe(false);
    expect(collectEditorialRecommendationFindings({ judges: regression }, '4.8.0')
      .some(f => f.code === 'RECOMMENDATION_DOCUMENT_WITHOUT_VALIDATION')).toBe(false);
    expect(documentsWithoutValidation('Missing documentation of compatibility requirements', 'Publish a compatibility guide')).toBe(false);
  });
  it('does not mistake a description of tests for executing them', () => {
    expect(documentsWithoutValidation('Strong compatibility coupling', 'Create a guide describing contract tests')).toBe(true);
    expect(documentsWithoutValidation('Strong compatibility coupling', 'Create a guide and run versioned contract tests')).toBe(false);
    expect(documentsWithoutValidation('Low traction', 'Publish a policy and measure adoption funnel conversion')).toBe(false);
  });
  it('states both self-checks only from 4.8.1', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Numen', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    expect(prompt('4.8.1')).toContain('after it is published, what observable change');
    expect(prompt('4.8.1')).toContain('Written numbers such as "one star"');
    expect(prompt('4.8.0')).not.toContain('after it is published, what observable change');
  });

  it('covers the post-4.8.1 structural regressions from the 2026-09-14 review week', () => {
    expect(documentsWithoutValidation(
      'The scope is divided between the core library and an AI CLI, fragmenting the audience.',
      'Publish a unified architectural roadmap for the divided scope.',
      true
    )).toBe(true);
    expect(documentsWithoutValidation(
      'Closed API changes can break compatibility with supported hosts.',
      'Publish a versioned compatibility schema for host API changes.',
      true
    )).toBe(true);
    expect(documentsWithoutValidation(
      'Missing architecture documentation leaves the scope undefined.',
      'Publish an architecture document defining the scope.',
      true
    )).toBe(false);
    expect(recommendationRefinementContractApplies('4.8.1')).toBe(false);
    expect(recommendationRefinementContractApplies('4.8.2')).toBe(true);
  });

  it('warns when an adoption step begins with an external party instead of repository-owned proof', () => {
    const concern = 'Low adoption and a narrow developer footprint limit traction.';
    expect(externalAdoptionWithoutProof(
      concern,
      'Collaborate with high-traffic frameworks to expand the developer footprint.'
    )).toBe(true);
    expect(externalAdoptionWithoutProof(
      concern,
      'Publish one upstream-ready adapter pull request, then ask one framework maintainer to review it.'
    )).toBe(false);
    const findings = collectEditorialRecommendationFindings({ judges: [{
      judge_id: 'marcus',
      concerns: [concern],
      recommended_next_step: {
        action: 'Collaborate with high-traffic frameworks to expand the developer footprint.'
      }
    }] }, '4.8.2');
    expect(findings.map(f => f.code)).toContain('RECOMMENDATION_EXTERNAL_DEPENDENCY_WITHOUT_PROOF');
  });

  it('teaches 4.8.2 the concrete repairs without changing the 4.8.1 archive contract', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Numen', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    for (const text of ['fragmented scope', 'versioned fixtures', 'upstream-ready pull request']) {
      expect(prompt('4.8.2')).toContain(text);
    }
    expect(prompt('4.8.1')).not.toContain('upstream-ready pull request');
  });

  it('treats a manually maintained matrix as documentation only from 4.8.3', () => {
    const concern = 'Twenty-four bundled parsers create uneven language compatibility and accuracy.';
    const action = 'Publish a versioned language support matrix listing every parser and its verified level.';
    expect(documentsWithoutValidation(concern, action, true, false)).toBe(false);
    expect(documentsWithoutValidation(concern, action, true, true)).toBe(true);
    expect(recommendationEvidenceContractApplies('4.8.2')).toBe(false);
    expect(recommendationEvidenceContractApplies('4.8.3')).toBe(true);
    expect(collectEditorialRecommendationFindings({ judges: [{
      judge_id: 'sarah', concerns: [concern], recommended_next_step: { action }
    }] }, '4.8.3').map(f => f.code)).toContain('RECOMMENDATION_DOCUMENT_WITHOUT_VALIDATION');
  });

  it('teaches 4.8.3 that a matrix must be generated from executable evidence', () => {
    const evaluator = new Evaluator() as any;
    const prompt = evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Numen', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion: '4.8.3'
    });
    expect(prompt).toContain('A manually maintained support or compatibility matrix is still a document');
    expect(prompt).toContain('generate it from passing fixtures');
  });

  it('covers the document-shaped 4.8.3 regressions observed on 2026-10-05', () => {
    const regressions = [
      {
        judge_id: 'sarah',
        concerns: ['The dual scope creates ambiguous packaging choices.'],
        recommended_next_step: { action: 'Draft a clear scope statement in the documentation.' }
      },
      {
        judge_id: 'marcus',
        concerns: ['The project is coupled to a sole hosted provider.'],
        recommended_next_step: { action: 'Draft an open adapter interface for third-party providers.' }
      },
      {
        judge_id: 'marcus',
        concerns: ['A single maintainer creates abandonment risk.'],
        recommended_next_step: { action: 'Draft an open-source contributor guide for an external maintainer.' }
      }
    ];
    const findings = collectEditorialRecommendationFindings({ judges: regressions }, '4.8.4');
    expect(findings.filter(f => f.code === 'RECOMMENDATION_DOCUMENT_WITHOUT_VALIDATION')).toHaveLength(3);
  });

  it('runs a short final replacement check only from 4.8.4', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Numen', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    expect(recommendationReturnCheckApplies('4.8.3')).toBe(false);
    expect(recommendationReturnCheckApplies('4.8.4')).toBe(true);
    expect(prompt('4.8.3')).not.toContain('FINAL RNS RETURN CHECK');
    expect(prompt('4.8.4')).toContain('FINAL RNS RETURN CHECK');
    expect(prompt('4.8.4')).toContain('implements one thin adapter and exercises it against a fixture');
    expect(prompt('4.8.4')).toContain('Do not return until all five actions pass');
  });

  it('makes concern directness and the smallest exercised slice explicit from 4.8.5', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Monid', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    expect(prompt('4.8.4')).not.toContain('A cache does not bound an upstream delay');
    expect(prompt('4.8.5')).toContain('A cache does not bound an upstream delay');
    expect(prompt('4.8.5')).toContain('one structured-error mapping');
    expect(prompt('4.8.5')).toContain('all-connectors bridge');
    expect(prompt('4.8.5')).toContain('smallest-slice check');
  });

  it('budgets the first action to one exercised seam from 4.8.6', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'DeepScient', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    expect(recommendationFeasibilityContractApplies('4.8.5')).toBe(false);
    expect(recommendationFeasibilityContractApplies('4.8.6')).toBe(true);
    expect(prompt('4.8.5')).not.toContain('FEASIBILITY BUDGET');
    expect(prompt('4.8.6')).toContain('one existing repository seam');
    expect(prompt('4.8.6')).toContain('full container worker');
    expect(prompt('4.8.6')).toContain('generic REST/MCP adapter library');
    expect(prompt('4.8.6')).toContain('one named success or stop signal');
  });

  it('requires a bounded transfer exercise for stewardship concerns from 4.8.7', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Unkernel', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    const currentRegressions = [
      {
        concern: 'A single primary author and unresolved issues create a stewardship bottleneck.',
        action: 'Document a multi-maintainer issue-triage protocol with a review rotation.'
      },
      {
        concern: 'Single-maintainer stewardship creates a bus-factor risk.',
        action: 'Add an automated release verification script with reproducible pass/fail output.'
      }
    ];
    expect(recommendationHandoffContractApplies('4.8.6')).toBe(false);
    expect(recommendationHandoffContractApplies('4.8.7')).toBe(true);
    for (const { concern, action } of currentRegressions) {
      expect(stewardshipWithoutHandoff(concern, action)).toBe(true);
    }
    expect(stewardshipWithoutHandoff(
      'Single-maintainer stewardship creates a bus-factor risk.',
      'Have a second contributor run one release through the existing script and record success, failure, and handoff gaps without the primary maintainer.'
    )).toBe(false);
    expect(prompt('4.8.6')).not.toContain('bounded handoff exercise');
    expect(prompt('4.8.7')).toContain('bounded handoff exercise');
    expect(prompt('4.8.7')).toContain('succeed without the primary maintainer');
  });

  it('keeps an unverified outside releaser off the first handoff step from 4.8.9 (#174)', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string): string => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Example', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    const legacy = prompt('4.8.8');
    expect(legacy).toContain('have one other contributor complete one release');
    expect(legacy).not.toContain('does not establish release access');
    for (const version of ['4.8.9', '4.9.0']) {
      const updated = prompt(version);
      expect(updated).not.toContain('have one other contributor complete one release');
      expect(updated).toContain('a fork, an open pull request, or community interest does not establish release access');
      expect(updated).toContain('one non-publishing rehearsal the maintainer can start independently');
      expect(updated).toContain('already has the required access for that specific task');
      expect(updated).toContain('call the result a rehearsal, not proof of shared ownership');
      expect(updated).toContain('A guide alone does not exercise a handoff');
    }
  });

  it('records stewardship handoff findings as advisory warnings only', () => {
    const concern = 'Single-maintainer stewardship creates abandonment risk.';
    const action = 'Publish a contribution guide and release automation for future maintainers.';
    expect(collectEditorialRecommendationFindings({ judges: [{
      judge_id: 'marcus', concerns: [concern], recommended_next_step: { action }
    }] }, '4.8.6').map(f => f.code)).not.toContain('RECOMMENDATION_STEWARDSHIP_WITHOUT_HANDOFF');
    const findings = collectEditorialRecommendationFindings({ judges: [{
      judge_id: 'marcus', concerns: [concern], recommended_next_step: { action }
    }] }, '4.8.7');
    const warning = findings.find(f => f.code === 'RECOMMENDATION_STEWARDSHIP_WITHOUT_HANDOFF');
    expect(warning?.severity).toBe('warning');
    expect(warning?.message).toContain('another contributor');
  });

  it('preserves no-analytics constraints and tests replication directly from 4.8.8 (#171)', () => {
    const evaluator = new Evaluator() as any;
    const prompt = (promptVersion: string) => evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'minimail', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion
    });
    const regressions = [
      {
        concern: 'The project has attention without demonstrated replication.',
        action: 'Instrument the existing docs site with a minimal adoption funnel: track distinct visits to the flash-command section and publish weekly drop-off.'
      },
      {
        concern: 'Adoption depends on a from-source path and nothing measures where adopters stop.',
        action: 'Instrument the install path with a local opt-in check, honoring the no-analytics stance, that records which step each user completes.'
      }
    ];
    expect(recommendationPrivacyContractApplies('4.8.7')).toBe(false);
    expect(recommendationPrivacyContractApplies('4.8.8')).toBe(true);
    expect(adoptionMeasurementProxyConflict(regressions[0].concern, regressions[0].action)).toContain('replication');
    expect(adoptionMeasurementProxyConflict(regressions[1].concern, regressions[1].action)).toContain('no-analytics');
    expect(prompt('4.8.7')).not.toContain('do not default to product telemetry');
    for (const expected of [
      'do not default to product telemetry',
      'Preserve every explicit privacy, local-first, or no-analytics constraint',
      'page visits do not prove a hardware mod or installation succeeded',
      'analytics is not forbidden, it is simply not the default'
    ]) expect(prompt('4.8.8')).toContain(expected);
  });

  it('records the two published proxy regressions as warnings, without banning valid analytics', () => {
    const regressions = [
      {
        judge_id: 'marcus',
        concerns: ['The project has attention without demonstrated replication.'],
        recommended_next_step: { action: 'Instrument the docs site with an adoption funnel that tracks distinct visits to the flash-command section.' }
      },
      {
        judge_id: 'alex',
        concerns: ['Adoption depends on a from-source path.'],
        recommended_next_step: { action: 'Instrument the install path with a local opt-in check, honoring the no-analytics stance, that records which step each user completes.' }
      }
    ];
    const current = collectEditorialRecommendationFindings({ judges: regressions }, '4.8.8')
      .filter(f => f.code === 'RECOMMENDATION_ADOPTION_MEASUREMENT_PROXY');
    expect(current).toHaveLength(2);
    expect(current.every(f => f.severity === 'warning')).toBe(true);
    expect(collectEditorialRecommendationFindings({ judges: regressions }, '4.8.7')
      .some(f => f.code === 'RECOMMENDATION_ADOPTION_MEASUREMENT_PROXY')).toBe(false);
    expect(adoptionMeasurementProxyConflict(
      'The existing opt-in analytics do not identify where users abandon onboarding.',
      'Use the existing opt-in analytics event to measure onboarding completion.'
    )).toBeNull();
    expect(adoptionMeasurementProxyConflict(
      'The project has attention without demonstrated replication.',
      'Ask three external modders to complete one build and flash, then record success and blockers in an issue template.'
    )).toBeNull();
  });
});

describe('saved snapshot consistency (#144)', () => {
  it('finds Wayfinder and Numen word-number disagreements across every field and occurrence', () => {
    const content = createEditorialFixture().generatedOutput;
    content.article.headline = 'Numen has one star';
    content.article.standfirst = 'Only 1 star; a single fork; three open issues.';
    content.article.jury_summary = 'Numen has one star. It still has one star.';
    content.article.final_verdict = 'Its single star leaves demand unproven.';
    content.judges[3].verdict = 'Only one star.';
    content.judges[4].concerns = ['The repository has only one star.'];
    content.judges[0].criteria[0].reasoning = 'A lone star.';
    content.judges[1].recommended_next_step.action = 'Investigate why only one star.';
    content.product.summary = 'A repository with one star.';
    const findings = collectMetadataConsistencyFindings(content, snapshot);
    expect(findings).toHaveLength(12);
    expect(new Set(findings.map(f => f.path)).size).toBe(9);
    expect(findings.every(f => f.severity === 'warning')).toBe(true);
  });
  it('accepts matching numeric and qualitative descriptions, and absent snapshots', () => {
    const content = { article: { jury_summary: 'Two stars, zero forks; low traction and near-zero stars.' } };
    expect(collectMetadataConsistencyFindings(content, snapshot)).toEqual([]);
    expect(collectMetadataConsistencyFindings(content)).toEqual([]);
    expect(collectMetadataConsistencyFindings(null, snapshot)).toEqual([]);
    expect(collectMetadataConsistencyFindings({ article: { jury_summary: '1,234 stars and twenty-one forks.' } }, { ...snapshot, stars: 1234, forks: 21 })).toEqual([]);
  });
  it('canonicalizes autonomous metric figures without changing scores or original input', () => {
    const { generatedOutput, context } = createEditorialFixture();
    generatedOutput.article.jury_summary = 'Numen has only one star.';
    const original = structuredClone(generatedOutput);
    const verdict = validateContent({ content: generatedOutput, originalContent: original,
      evidences: context.evidences, metadataSnapshot: snapshot, humanEdited: false, promptVersion: '4.0.0' });
    expect(verdict.status).toBe('passed');
    expect(verdict.warnings.filter(f => f.code === 'METADATA_NUMBER_MISMATCH')).toHaveLength(0);
    expect(verdict.repairs.filter(r => r.code === 'METADATA_NUMBER_CANONICALIZED')).toHaveLength(1);
    expect((verdict.content as any).article.jury_summary).toBe('Numen has only 2 stars.');
    expect((verdict.content as any).judges.map((j: any) => j.criteria.map((c: any) => c.score)))
      .toEqual(original.judges.map(j => j.criteria.map(c => c.score)));
    expect(generatedOutput).toEqual(original);
  });

  it('preserves human-edited prose and records a warning', () => {
    const { generatedOutput, context } = createEditorialFixture();
    generatedOutput.article.jury_summary = 'Numen has only one star.';
    const verdict = validateContent({ content: generatedOutput, originalContent: structuredClone(generatedOutput),
      evidences: context.evidences, metadataSnapshot: snapshot, humanEdited: true, promptVersion: '4.0.0' });
    expect(verdict.status).toBe('passed');
    expect(verdict.repairs.filter(r => r.code === 'METADATA_NUMBER_CANONICALIZED')).toHaveLength(0);
    expect(verdict.warnings.filter(f => f.code === 'METADATA_NUMBER_MISMATCH')).toHaveLength(1);
    expect((verdict.content as any).article.jury_summary).toBe('Numen has only one star.');
  });

  it('repairs every generated mismatch including Talorys-style stars and open issues', () => {
    const content = {
      article: { jury_summary: 'Talorys is capturing 648 stars with a single fork and three open issues.' }
    };
    const saved = { ...snapshot, stars: 952, forks: 0, open_issues: 7 };
    const repairs = repairMetadataConsistency(content, saved);
    expect(repairs).toHaveLength(3);
    expect(content.article.jury_summary).toBe(
      'Talorys is capturing 952 stars with 0 forks and 7 open issues.'
    );
    expect(collectMetadataConsistencyFindings(content, saved)).toEqual([]);
  });

  it('teaches 4.8.3 to check every metric against a scratch checklist or remove it', () => {
    const evaluator = new Evaluator() as any;
    const prompt = evaluator.buildEditorialPrompt({
      canonicalDisplayName: 'Numen', candidate: { canonicalUrl: 'https://example.com' },
      sanitizedMetadata: {}, metadataSnapshot: snapshot, budgeted: [], promptVersion: '4.8.3'
    });
    expect(prompt).toContain('scratch checklist containing exactly the saved Stars, Forks, and Open Issues values');
    expect(prompt).toContain('If you cannot make it exact, remove the figure');
    expect(prompt).toContain('Never supply a repository metric from model memory');
  });
});
