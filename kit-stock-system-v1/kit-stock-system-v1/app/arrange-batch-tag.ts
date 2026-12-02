export const validArrangeBatchId = (value: string) => /^BATCH-[A-F0-9]{32}$/.test(value);
export const MAX_ARRANGE_BATCH_PICKS = 30;

export function arrangePickQr(pickId: number, sourceTagId: string) {
  return `KITPICK|${pickId}|${sourceTagId}`;
}

export function parseArrangePickQr(raw: string) {
  const match = /^KITPICK\|([1-9]\d*)\|(KITSTK-[A-Z0-9-]+)$/i.exec(raw.trim());
  const pickId = Number(match?.[1]);
  return match && Number.isSafeInteger(pickId) ? { pickId, sourceTagId: match[2].toUpperCase() } : null;
}
