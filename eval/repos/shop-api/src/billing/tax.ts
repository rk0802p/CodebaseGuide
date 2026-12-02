const STATE_TAX_RATES: Record<string, number> = {
  CA: 0.0825,
  NY: 0.08875,
  TX: 0.0625,
  OR: 0,
};

export function calculateSalesTax(
  subtotalCents: number,
  stateCode: string,
  fallbackRate = 0.08,
): number {
  const rate = STATE_TAX_RATES[stateCode.toUpperCase()] ?? fallbackRate;
  return Math.round(subtotalCents * rate);
}

export function formatCurrencyCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
