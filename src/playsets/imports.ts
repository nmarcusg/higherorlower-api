/**
 * Compatibility shim for the original import helpers.
 *
 * Provider refresh now lives in `src/catalog/refresh.ts` and the
 * `catalog:refresh` CLI. This module stays only because existing seed/test code
 * imports the pure validation helpers from here.
 */
export {
  isValidItemValue,
  isSyntheticPlayset,
  normalizeItemName,
} from './validation';
