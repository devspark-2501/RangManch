export function normalizeExtraTableCount(extraTableCount) {
  const parsed = Number(extraTableCount);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

export function calculateTotalAmount(exhibition, extraTableCount) {
  const safeCount = normalizeExtraTableCount(extraTableCount);
  const entryCost = Number(exhibition?.entryCost) || 0;
  const extraTableCost = Number(exhibition?.extraTableCost) || 0;
  const comboEnabled = Boolean(exhibition?.twoTableComboEnabled);
  const comboPrice = Number(exhibition?.twoTableComboPrice) || 0;

  if (safeCount === 2 && comboEnabled && comboPrice > 0) {
    return entryCost + comboPrice;
  }

  return entryCost + extraTableCost * safeCount;
}