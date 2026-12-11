/** Package managers that doctor gives install commands for. */
export type PackageManager = 'apt-get' | 'brew' | 'dnf' | 'pacman';

/**
 * A program that core or a plugin runs from the gateway host's PATH.
 * Doctor checks each declared program; see docs/operations.md#host-programs.
 */
export interface HostProgram {
  /** Debian package that provides the program. It is also the check ID. */
  debian: string;
  /** What stops working without the program, in each workspace locale. */
  features: readonly { en: string; 'zh-TW': string }[];
  /** Official install instructions, shown when no known package manager is found. */
  installUrl?: string;
  /** Package names for other package managers where they differ from `debian`. */
  packages?: Partial<Record<Exclude<PackageManager, 'apt-get'>, string>>;
  /** Executable name looked up on PATH, such as `ffmpeg`. */
  program: string;
  /** A missing required program fails doctor; a missing optional one warns. */
  required: boolean;
}

/**
 * A feature needs a host program that is not on PATH. Core turns it into a
 * localized tool result that names the program.
 */
export class HostProgramMissing extends Error {
  readonly program: string;

  constructor(program: string, options?: ErrorOptions) {
    super(`Host ${program} is missing from PATH`, options);
    this.name = 'HostProgramMissing';
    this.program = program;
  }
}
