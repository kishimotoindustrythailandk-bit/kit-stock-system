export type PartExcelValues = { materialCode: string; partName: string; customer: string; location: string; standardQty: number };
export type PartExcelSnapshot = PartExcelValues & { updatedAt: string };
export type PartExcelChange = { before: PartExcelSnapshot; after: PartExcelValues };
export type PartExcelPreview = { changes: PartExcelChange[]; missing: string[]; unchanged: number };

export function readPartExcelValues(value: unknown): PartExcelValues | null {
  if (!value || typeof value !== "object") return null;
  const { materialCode, partName, customer, location, standardQty } = value as PartExcelValues;
  if (typeof materialCode !== "string" || !materialCode.trim() || materialCode.trim().length > 100
    || typeof partName !== "string" || !partName.trim() || partName.trim().length > 240
    || typeof customer !== "string" || customer.trim().length > 160
    || typeof location !== "string" || location.trim().length > 160
    || !Number.isSafeInteger(standardQty) || standardQty <= 0) return null;
  return { materialCode: materialCode.trim().toUpperCase(), partName: partName.trim(),
    customer: customer.trim(), location: location.trim().toUpperCase(), standardQty };
}

export const PART_EXCEL_FIELDS = ["partName", "customer", "location", "standardQty"] as const;

export function previewPartExcelUpdate(parts: PartExcelValues[], current: PartExcelSnapshot[]): PartExcelPreview {
  const currentByCode = new Map(current.map((part) => [part.materialCode, part]));
  const result: PartExcelPreview = { changes: [], missing: [], unchanged: 0 };
  for (const part of parts) {
    const before = currentByCode.get(part.materialCode);
    if (!before) { result.missing.push(part.materialCode); continue; }
    const after = { ...part, customer: part.customer || before.customer, location: part.location || before.location };
    if (PART_EXCEL_FIELDS.some((field) => after[field] !== before[field])) result.changes.push({ before, after });
    else result.unchanged++;
  }
  return result;
}

export function readPartExcelChange(value: unknown): PartExcelChange | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as PartExcelChange;
  const before = candidate.before;
  const after = readPartExcelValues(candidate.after);
  if (!after || !before || before.materialCode !== after.materialCode
    || typeof before.partName !== "string" || typeof before.customer !== "string"
    || typeof before.location !== "string" || !Number.isSafeInteger(before.standardQty)
    || typeof before.updatedAt !== "string" || before.updatedAt.length > 64) return null;
  // Preserve exact old field values (including case/whitespace) for the guarded UPDATE.
  for (const field of ["partName", "customer", "location"] as const) {
    if (candidate.after[field] === before[field]) after[field] = before[field];
  }
  const row = previewPartExcelUpdate([after], [before]).changes[0];
  return row || null;
}

export const UPDATE_PART_EXCEL_SQL = `
  UPDATE stock_parts
  SET part_name=?2, customer=?3, location=?4, standard_qty=?5, updated_at=CURRENT_TIMESTAMP
  WHERE material_code=?1 AND part_name IS ?6 AND customer IS ?7 AND location IS ?8
    AND standard_qty IS ?9 AND updated_at IS ?10
`;

export function partExcelUpdateArgs({ before, after }: PartExcelChange) {
  return [after.materialCode, after.partName, after.customer, after.location, after.standardQty,
    before.partName, before.customer, before.location, before.standardQty, before.updatedAt];
}
