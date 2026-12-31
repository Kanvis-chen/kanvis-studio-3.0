export class DomainError extends Error {
  readonly code: string;
  readonly statusCode?: number | undefined;

  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    if (statusCode !== undefined) this.statusCode = statusCode;
  }
}

export class RevisionConflictError extends DomainError {
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(expectedRevision: number, actualRevision: number) {
    super(
      "REVISION_CONFLICT",
      `Project revision conflict: expected ${expectedRevision}, current revision is ${actualRevision}.`,
    );
    this.name = "RevisionConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}
