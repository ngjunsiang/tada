/**
 * The api's query page cap — `QueryRequest.count` is `le=100`
 * (memogarden-api schemas/semantic.py); a larger `count` 400s the whole
 * pull (the 5.1b E2E caught exactly that 500-vs-100 bug — do not repeat
 * it). Session-module local so the browser-clean import graph never needs
 * the drain wire modules for this number.
 */

export const MAX_QUERY_PAGE_RECORDS = 100
