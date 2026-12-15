/* Exact V2 upper bound: 512 MiB RGBA + 32 MiB masks + 192 MiB originals.
 * V1's 192 MiB limit is unchanged. No compression ratio is assumed. */
export const PROJECT_V2_MAX_BYTES = (512 + 32 + 192) * 1048576 + 131072 + 12;
export const PROJECT_STRIP_ROWS = 128;
