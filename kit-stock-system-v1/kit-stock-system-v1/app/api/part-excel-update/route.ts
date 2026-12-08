import { getCurrentUser, hasPermission } from "../../cloudflare-auth";
import { getRuntimeEnv } from "../../../runtime/env";
import { writeAuditLog } from "../../audit-log";
import { partExcelUpdateArgs, previewPartExcelUpdate, readPartExcelChange, readPartExcelValues, UPDATE_PART_EXCEL_SQL,
  type PartExcelSnapshot } from "../../part-excel-update";

const error = (message: string, status: number) => Response.json({ error: message }, { status });
const unique = (codes: string[]) => new Set(codes).size === codes.length;

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return error("กรุณาเข้าสู่ระบบ", 401);
  if (!hasPermission(user, "parts") || !hasPermission(user, "parts-edit")) return error("ไม่มีสิทธิ์อัปเดตทะเบียน Part", 403);
  const db = getRuntimeEnv().DB;
  if (!db) return error("ไม่สามารถเชื่อมต่อฐานข้อมูลทะเบียน Part", 503);
  const body = await request.json().catch(() => null) as { mode?: unknown; rows?: unknown } | null;
  if (!body || !Array.isArray(body.rows) || body.rows.length < 1 || body.rows.length > 2000) {
    return error("ไฟล์ต้องมีข้อมูล Part 1–2,000 รายการ", 400);
  }
  if (body.mode === "preview") {
    const parts = (body.rows as unknown[]).map(readPartExcelValues);
    if (!parts.every((part) => part !== null) || !unique(parts.map((part) => part.materialCode))) {
      return error("ข้อมูล Part ไม่ครบ ไม่ถูกต้อง หรือมี Part No. ซ้ำในไฟล์", 400);
    }
    try {
      const current = await db.prepare(`SELECT material_code AS materialCode, part_name AS partName,
        customer, location, standard_qty AS standardQty, updated_at AS updatedAt FROM stock_parts`).all<PartExcelSnapshot>();
      return Response.json(previewPartExcelUpdate(parts, current.results));
    } catch (caught) {
      console.error("Part Excel preview failed", caught);
      return error("ตรวจสอบข้อมูลทะเบียน Part ไม่สำเร็จ", 500);
    }
  }
  if (body.mode !== "apply") return error("ไม่รู้จักโหมดอัปเดตทะเบียน Part", 400);
  const changes = (body.rows as unknown[]).map(readPartExcelChange);
  if (!changes.every((row) => row !== null) || !unique(changes.map((row) => row.after.materialCode))) {
    return error("ข้อมูลยืนยันไม่ถูกต้อง กรุณาตรวจสอบไฟล์ใหม่", 400);
  }
  const updated: string[] = [];
  const conflicts: string[] = [];
  let failed = false;
  for (let index = 0; index < changes.length; index += 100) {
    const batch = changes.slice(index, index + 100);
    try {
      const results = await db.batch(batch.map((row) => db.prepare(UPDATE_PART_EXCEL_SQL).bind(...partExcelUpdateArgs(row))));
      results.forEach((result, position) => {
        (Number(result.meta.changes) > 0 ? updated : conflicts).push(batch[position].after.materialCode);
      });
    } catch (caught) {
      console.error("Part Excel apply failed", caught);
      failed = true;
      break;
    }
  }
  if (updated.length) await writeAuditLog(user, {
    module: "parts", moduleLabel: "ทะเบียน Part", action: "update_parts_excel", actionLabel: "อัปเดต Part เดิมจาก Excel",
    entityType: "stock_part_import", summary: `อัปเดต Part เดิมจาก Excel ${updated.length} รายการ`,
    details: { updated: updated.length, conflicts: conflicts.length, failed, materialCodes: updated },
  }, request);
  return Response.json({ updated: updated.length, conflicts, failed, unprocessed: changes.length - updated.length - conflicts.length });
}
