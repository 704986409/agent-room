export class ForbiddenLaunchFlagError extends Error {
  readonly flag: string;
  constructor(flag: string);
}

export interface ForbiddenLaunchExtra {
  /** Cursor cli-config.json `approvalMode`. `unrestricted` is refused. */
  approvalMode?: string;
  /** Args checked together with `argv` (user-supplied extras not yet merged). */
  extraArgs?: readonly string[];
}

export function assertNoForbiddenLaunchFlags(
  adapterId: string,
  argv: readonly string[],
  extra?: ForbiddenLaunchExtra,
): void;
