/**
 * Limits on calls to /mcp. Kept out of index.ts: workerd treats every named
 * export of the worker's entry module as an entrypoint, so a plain value
 * exported there stops `wrangler dev` from starting.
 */

/** The MCP SDK's limit on a request body; images sent inline as base64 count against it. */
export const MCP_MAX_BODY = 4 * 1024 * 1024;
