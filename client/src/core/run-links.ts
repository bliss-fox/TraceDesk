import type { RunLinkRepairReason, VerificationRunRecord } from './types.js';

export type ResolutionValidationResult =
  | { valid: true; target: VerificationRunRecord }
  | { valid: false; reason: RunLinkRepairReason };

/**
 * Single validation rule for follow-up pass references across creation, manual linking,
 * dashboard counts, attention alerts, UI filtering, and handoff export:
 * a valid resolution must point from a FAIL run to a distinct, existing PASS run
 * inside the exact same workspace.
 */
export function validateRunResolutionLink(
  source: Pick<VerificationRunRecord, 'runId' | 'workspaceId' | 'verdict' | 'resolvedByRunId'>,
  runsById: ReadonlyMap<string, Pick<VerificationRunRecord, 'runId' | 'workspaceId' | 'verdict'>>,
): ResolutionValidationResult {
  if (!source.resolvedByRunId) {
    return { valid: false, reason: 'target_missing' };
  }
  if (source.verdict !== 'fail') {
    return { valid: false, reason: 'non_fail_source' };
  }
  if (source.resolvedByRunId === source.runId) {
    return { valid: false, reason: 'self_reference' };
  }
  const target = runsById.get(source.resolvedByRunId);
  if (!target) {
    return { valid: false, reason: 'target_missing' };
  }
  if (target.workspaceId !== source.workspaceId) {
    return { valid: false, reason: 'cross_workspace_target' };
  }
  if (target.verdict !== 'pass') {
    return { valid: false, reason: 'target_not_pass' };
  }
  return { valid: true, target: target as VerificationRunRecord };
}

export function indexRunsById(runs: readonly VerificationRunRecord[]): Map<string, VerificationRunRecord> {
  const map = new Map<string, VerificationRunRecord>();
  for (const r of runs) {
    map.set(r.runId, r);
  }
  return map;
}

export function resolveValidFollowUpPass(
  run: VerificationRunRecord,
  runsById: ReadonlyMap<string, VerificationRunRecord>,
): VerificationRunRecord | null {
  if (!run.resolvedByRunId) return null;
  const check = validateRunResolutionLink(run, runsById);
  return check.valid ? check.target : null;
}

export function isUnresolvedFailure(
  run: VerificationRunRecord,
  runsById: ReadonlyMap<string, VerificationRunRecord>,
): boolean {
  return run.verdict === 'fail' && resolveValidFollowUpPass(run, runsById) === null;
}
