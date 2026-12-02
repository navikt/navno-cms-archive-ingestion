// The logger type that the ingester takes, and two small helpers for logging.

/** Where the ingester logs. `console` fits this type, and so does the logger from `@navikt/navno-logger`. */
export type Logger = {
	info: (message: string, ...details: unknown[]) => void;
	warn: (message: string, ...details: unknown[]) => void;
	error: (message: string, ...details: unknown[]) => void;
};

/** A logger that logs nothing. */
export const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * The message of something that was thrown.
 *
 * @example
 * `messageOf(new Error('The index is read-only'))` → `'The index is read-only'`
 * `messageOf('timeout')` → `'timeout'`
 */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
