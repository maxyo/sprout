export type ContinuationOutcomeUncertainPhase =
  | 'snapshot_persistence'
  | 'artifact_capture';

export class ContinuationOutcomeUncertainError extends Error {
  readonly phase: ContinuationOutcomeUncertainPhase;

  constructor(phase: ContinuationOutcomeUncertainPhase) {
    super('The continuation outcome is uncertain after model dispatch.');
    this.name = 'ContinuationOutcomeUncertainError';
    this.phase = phase;
  }
}
