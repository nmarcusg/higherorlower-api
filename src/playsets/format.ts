import { Prisma } from '@prisma/client';
import { CREATOR_DISPLAY_VALUE_MAX } from './schemas';

const PREFIX_CURRENCY_UNITS = /^[€£¥₱₹₩$]$/u;
const ATTACHED_SUFFIX_UNITS = /^(?:%|°|\/)/u;

/**
 * Format a numeric playset item value together with its unit and optional
 * decimal precision (`0`–`6` fixed places, or `null`/`undefined` for Auto
 * with trailing fractional zeros trimmed).
 */
export function formatPlaysetDisplayValue(
  value: Prisma.Decimal | number | string,
  metricUnit: string,
  decimalPlaces?: number | null,
): string {
  const decimal = value instanceof Prisma.Decimal ? value : new Prisma.Decimal(String(value));
  if (!decimal.isFinite()) {
    return String(value).slice(0, CREATOR_DISPLAY_VALUE_MAX);
  }

  let fixed: string;
  if (
    typeof decimalPlaces === 'number' &&
    Number.isInteger(decimalPlaces) &&
    decimalPlaces >= 0 &&
    decimalPlaces <= 6
  ) {
    fixed = decimal.toDecimalPlaces(decimalPlaces, Prisma.Decimal.ROUND_HALF_UP).toFixed(decimalPlaces);
  } else {
    // Auto mode: exact non-scientific string, trimming trailing fractional zeros.
    const raw = decimal.toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP).toFixed();
    if (raw.includes('.')) {
      const [intPart, fracPart] = raw.split('.');
      const trimmedFrac = fracPart.replace(/0+$/, '');
      fixed = trimmedFrac ? `${intPart}.${trimmedFrac}` : intPart;
    } else {
      fixed = raw;
    }
  }

  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [intDigits, fracDigits] = unsigned.split('.');
  const groupedInt = intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const numText = fracDigits !== undefined ? `${groupedInt}.${fracDigits}` : groupedInt;
  const sign = negative && numText !== '0' && !/^0(?:\.0+)?$/.test(numText) ? '-' : '';

  const unit = metricUnit.trim();
  let formatted: string;
  if (!unit) {
    formatted = `${sign}${numText}`;
  } else if (PREFIX_CURRENCY_UNITS.test(unit)) {
    formatted = `${sign}${unit}${numText}`;
  } else if (ATTACHED_SUFFIX_UNITS.test(unit)) {
    formatted = `${sign}${numText}${unit}`;
  } else {
    formatted = `${sign}${numText} ${unit}`;
  }

  return formatted.slice(0, CREATOR_DISPLAY_VALUE_MAX);
}
