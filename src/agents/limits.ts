/** Limits shared by the model loop and the gateway bridge; a module of its own so the bridge starts fast. */
export const MAX_REPAIRS = 2;
export const MAX_REPEATED_FAILURES = 2;
/** Identical successful calls (same tool, arguments and result) allowed to repeat before the node stops: no progress. */
export const MAX_NO_PROGRESS = 2;

/** The write tools named in `completes_with` that the node has not yet called successfully. */
export function missingReceipts(required: string[] | undefined, written: string[] | undefined): string[] {
  return (required ?? []).filter((ref) => !(written ?? []).includes(ref));
}
