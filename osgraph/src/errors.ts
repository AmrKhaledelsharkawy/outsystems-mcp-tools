/** Error type every osgraph tool and command throws; the server turns it into a structured response. */
import type { OsgraphErrorCode } from "./types.js";

export class OsgraphToolError extends Error {
  readonly code: OsgraphErrorCode;
  readonly details?: unknown;
  constructor(code: OsgraphErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "OsgraphToolError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
