import { safeErrorMessage } from "../../api-error";
import { getCurrentUser, hasPermission } from "../../cloudflare-auth";
import { customerPartBase } from "../../customer-part-code";
import { getRuntimeEnv } from "../../../runtime/env";
import { writeAuditLog } from "../../audit-log";

type ImportRow = {
  sourceKey?: string;
  doNo?: string;
  seq?: number;
  lotNo?: string;
  materialCode?: string;
  materialDescription?: string;
  site?: string;
  fact?: string;
  line?: string;
  shop?: string;
  reqQty?: number;
  deliveryDate?: string;
  deliveryTime?: string;
};

function clean(value: unknown, max = 180) {
  return String(value ?? "").trim().slice(0, max);
}

const JSON_IMPORT_CHUNK_SIZE = 250;

type PreparedDue = Required<ImportRow> & { row: number; partBase: string; originalCode: string };

async function prepareDueRows(db: D1Database, rows: Required<ImportRow>[]) {
  const bases = [...new Set(rows.map((row) => customerPartBase(row.materialCode)).filter(Boolean))];
  const partsByBase = new Map<string, Array<{ code: string; active: number; customer: string }>>();
  for (let offset = 0; offset < bases.length; offset += JSON_IMPORT_CHUNK_SIZE) {
    const parts = await db.prepare(`
      SELECT b.value AS base, p.material_code AS code, p.active, p.customer
      FROM json_each(?1) b JOIN stock_parts p
        ON p.material_code IN (b.value, b.value || '-F', b.value || '-1')
    `).bind(JSON.stringify(bases.slice(offset, offset + JSON_IMPORT_CHUNK_SIZE)))
      .all<{ base: string; code: string; active: number; customer: string }>();
    for (const { base, ...part } of parts.results) {
      const matches = partsByBase.get(base) || [];
      matches.push(part);
      partsByBase.set(base, matches);
    }
  }
  const issues: Array<{ row: number; materialCode: string; message: string }> = [];
  const mappings: Array<{ row: number; from: string; to: string }> = [];
  const prepared: PreparedDue[] = [];
  const seenKeys = new Set<string>();
  const seenTransitionLines = new Map<string, number>();
  for (const [index, line] of rows.entries()) {
    const row = index + 1;
    const originalCode = line.materialCode;
    let materialCode = originalCode;
    const base = customerPartBase(originalCode);
    const parts = base ? partsByBase.get(base) || [] : [];
    const issue = (message: string) => issues.push({ row, materialCode: originalCode, message });
    const exact = parts.find((part) => part.code === originalCode && part.active);
    if (!exact && parts.length > 1) {
      issue("พบหลาย Part ที่ใช้รหัสหลักเดียวกัน กรุณาตรวจทะเบียน Part ก่อนนำเข้า");
      continue;
    }
    if (exact || parts.length === 1) {
      const part = exact || parts[0];
      if (!part.active || (part.code !== originalCode && !part.customer?.trim())) {
        issue("Part ไม่ได้เปิดใช้งาน หรือยังไม่ได้ระบุลูกค้าสำหรับจับคู่รหัส");
        continue;
      }
      materialCode = part.code;
    } else if (base && originalCode.endsWith("-1")) {
      issue("ไม่พบ Part เดิมในทะเบียนสำหรับรหัส -1 นี้");
      continue;
    }
    // Legacy Due files can contain pre-registration Part codes. Preserve
    // those exact codes instead of guessing a match or creating a Part.
    const partBase = parts.length === 1 && base ? base : "";
    const identity = JSON.stringify([partBase || materialCode, line.doNo, line.seq, line.lotNo, line.deliveryDate, line.deliveryTime, line.fact, line.line, line.shop]);
    const earlier = seenTransitionLines.get(identity);
    if (seenKeys.has(line.sourceKey) || earlier !== undefined) {
      issue(earlier !== undefined ? `งานซ้ำกับรายการที่ ${earlier} ในไฟล์เดียวกัน` : "รหัสรายการ Due ซ้ำในไฟล์เดียวกัน");
      continue;
    }
    seenKeys.add(line.sourceKey);
    seenTransitionLines.set(identity, row);
    if (materialCode !== originalCode) mappings.push({ row, from: originalCode, to: materialCode });
    prepared.push({ ...line, row, partBase, originalCode, materialCode });
  }
  return { prepared, mappings, issues };
}

// Not tied to sheet, row number, or quantity: a changed quantity on an
// existing order line must not silently create another order line.
const duplicateDue = `EXISTS (
  SELECT 1 FROM delivery_due_lines d
  WHERE d.source_key = json_extract(r.value, '$.sourceKey')
) OR (
  json_extract(r.value, '$.partBase') <> '' AND EXISTS (
    SELECT 1 FROM delivery_due_lines d
    WHERE d.material_code IN (json_extract(r.value, '$.partBase'),
      json_extract(r.value, '$.partBase') || '-F', json_extract(r.value, '$.partBase') || '-1')
      AND d.do_no = json_extract(r.value, '$.doNo')
      AND d.seq = json_extract(r.value, '$.seq')
      AND d.lot_no = json_extract(r.value, '$.lotNo')
      AND d.delivery_date = json_extract(r.value, '$.deliveryDate')
      AND d.delivery_time = json_extract(r.value, '$.deliveryTime')
      AND d.fact = json_extract(r.value, '$.fact')
      AND d.line = json_extract(r.value, '$.line')
      AND d.shop = json_extract(r.value, '$.shop')
  )
)`;

const insertDueSql = `
    INSERT INTO delivery_due_lines (
      import_id, source_key, do_no, seq, lot_no, material_code, material_description,
      site, fact, line, shop, req_qty, delivery_date, delivery_time, status, created_at
    )
    SELECT
      (SELECT id FROM delivery_imports WHERE import_token = ?1),
      CASE WHEN ${duplicateDue} THEN NULL ELSE json_extract(value, '$.sourceKey') END,
      json_extract(value, '$.doNo'),
      CAST(json_extract(value, '$.seq') AS INTEGER),
      json_extract(value, '$.lotNo'),
      json_extract(value, '$.materialCode'),
      json_extract(value, '$.materialDescription'),
      json_extract(value, '$.site'),
      json_extract(value, '$.fact'),
      json_extract(value, '$.line'),
      json_extract(value, '$.shop'),
      CAST(json_extract(value, '$.reqQty') AS INTEGER),
      json_extract(value, '$.deliveryDate'),
      json_extract(value, '$.deliveryTime'),
      'pending',
      CURRENT_TIMESTAMP
    FROM json_each(?2) r
  `;

function dueChunks(rows: PreparedDue[]) {
  const chunks: string[] = [];
  for (let offset = 0; offset < rows.length; offset += JSON_IMPORT_CHUNK_SIZE) {
    chunks.push(JSON.stringify(rows.slice(offset, offset + JSON_IMPORT_CHUNK_SIZE)));
  }
  return chunks;
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401 });
    if (!hasPermission(user, "plan") || !hasPermission(user, "plan-edit")) return Response.json({ error: "บัญชีนี้มีสิทธิ์ดูแผน Due เท่านั้น" }, { status: 403 });
    const payload = await request.json() as {
      importToken?: string;
      fileName?: string;
      rows?: ImportRow[];
      mode?: "preview" | "commit";
      expectedMappings?: Array<{ row: number; from: string; to: string }>;
    };
    const importToken = clean(payload.importToken, 240);
    const fileName = clean(payload.fileName, 200);
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    if (!importToken || !fileName || !rows.length) {
      return Response.json({ error: "ไม่พบข้อมูล Due ที่จะนำเข้า" }, { status: 400 });
    }
    if (rows.length > 2500) {
      return Response.json({ error: "ไฟล์มีรายการมากเกิน 2,500 รายการ" }, { status: 400 });
    }

    const normalized = rows.map((row, index) => {
      const seq = Number(row.seq);
      const reqQty = Number(row.reqQty);
      const item = {
        sourceKey: clean(row.sourceKey, 500),
        doNo: clean(row.doNo, 100).toUpperCase(),
        seq,
        lotNo: clean(row.lotNo, 100).toUpperCase(),
        materialCode: clean(row.materialCode, 100).toUpperCase(),
        materialDescription: clean(row.materialDescription, 240),
        site: clean(row.site, 60).toUpperCase(),
        fact: clean(row.fact, 60).toUpperCase(),
        line: clean(row.line, 80).toUpperCase(),
        shop: clean(row.shop, 120).toUpperCase(),
        reqQty,
        deliveryDate: clean(row.deliveryDate, 10),
        deliveryTime: clean(row.deliveryTime, 30),
      };
      if (!item.sourceKey || !item.doNo || !item.materialCode || !item.fact || !item.deliveryDate || !item.deliveryTime || !Number.isInteger(seq) || !Number.isInteger(reqQty) || reqQty <= 0) {
        throw new Error(`ข้อมูลแถวที่ ${index + 1} ไม่ครบหรือจำนวนไม่ถูกต้อง`);
      }
      return item;
    });

    const { DB } = getRuntimeEnv();
    if (!DB) throw new Error("ไม่พบการเชื่อมต่อ D1");
    const { prepared, issues, mappings } = await prepareDueRows(DB, normalized);
    const chunks = dueChunks(prepared);
    for (const chunk of chunks) {
      const duplicates = await DB.prepare(`
        SELECT json_extract(r.value, '$.row') AS row, json_extract(r.value, '$.originalCode') AS materialCode
        FROM json_each(?1) r WHERE ${duplicateDue}
      `).bind(chunk).all<{ row: number; materialCode: string }>();
      issues.push(...duplicates.results.map((item) => ({ ...item, message: "พบงาน Due นี้ในระบบแล้ว ตรวจสอบก่อนนำเข้าเพื่อไม่ให้ยอดซ้ำ" })));
    }
    issues.sort((a, b) => a.row - b.row);
    if (issues.length || payload.mode === "preview") {
      return Response.json({ mappings, issues, ...(issues.length && payload.mode !== "preview"
        ? { error: "มีรายการต้องตรวจสอบ ยังไม่ได้บันทึกไฟล์ Due" } : {}) },
        { status: issues.length && payload.mode !== "preview" ? 409 : 200 });
    }
    if (JSON.stringify(payload.expectedMappings ?? []) !== JSON.stringify(mappings)) {
      return Response.json({ error: "ผลจับคู่รหัสยังไม่ได้ยืนยันหรือมีการเปลี่ยนแปลง กรุณาอ่านไฟล์ใหม่ก่อนนำเข้า" }, { status: 409 });
    }
    const duplicate = await DB.prepare("SELECT id FROM delivery_imports WHERE import_token = ?1").bind(importToken).first();
    if (duplicate) {
      return Response.json({ error: "ไฟล์นี้ถูกนำเข้าแล้ว ระบบจึงไม่บันทึกซ้ำ" }, { status: 409 });
    }

    const totalQty = prepared.reduce((sum, row) => sum + row.reqQty, 0);
    // Recheck duplicate identity within the same atomic write. A NULL source
    // key aborts the whole batch if another import has already added the Due.
    const [created] = await DB.batch<{ id: number }>([
      DB.prepare(`INSERT INTO delivery_imports (import_token, file_name, row_count, total_qty, imported_by_name, imported_by_email)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id`)
        .bind(importToken, fileName, prepared.length, totalQty, user.displayName, user.email),
      ...chunks.map((chunk) => DB.prepare(insertDueSql).bind(importToken, chunk)),
    ]);
    const importId = created.results[0].id;

    await writeAuditLog(user, {
      module: "plan", moduleLabel: "แผนส่งงาน (Due)", action: "import_due", actionLabel: "นำเข้าไฟล์ Due",
      entityType: "delivery_import", entityId: importId,
      summary: `นำเข้า ${fileName} จำนวน ${normalized.length} รายการ รวม ${totalQty} ชิ้น`,
      details: { fileName, rowCount: prepared.length, totalQty, customerCodeMappings: mappings },
    }, request);

    return Response.json({ importId, rowCount: prepared.length, totalQty, mappedCount: mappings.length }, { status: 201 });
  } catch (error) {
    const message = error && typeof error === "object" && "message" in error
      ? String(error.message) : "นำเข้าไฟล์ไม่สำเร็จ";
    const duplicate = /unique|constraint/i.test(message);
    return Response.json({
      error: duplicate ? "มีรายการ Due นี้อยู่ในระบบแล้ว กรุณาตรวจสอบไฟล์ที่เคยนำเข้า" : safeErrorMessage(error, "นำเข้าไฟล์ไม่สำเร็จ"),
    }, { status: duplicate ? 409 : 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401 });
    if (user.role !== "admin") return Response.json({ error: "เฉพาะ Admin เท่านั้นที่ลบข้อมูลนำเข้าได้" }, { status: 403 });
    const body = await request.json() as { id?: number; confirmActivity?: boolean };
    const importId = Number(body.id);
    if (!Number.isInteger(importId) || importId <= 0) return Response.json({ error: "ไม่พบชุดข้อมูลนำเข้า" }, { status: 400 });
    const { DB } = getRuntimeEnv();
    if (!DB) return Response.json({ error: "ไม่พบการเชื่อมต่อ D1" }, { status: 500 });
    const target = await DB.prepare(`
      SELECT id, file_name AS fileName, row_count AS rowCount, total_qty AS totalQty
      FROM delivery_imports WHERE id = ?1 LIMIT 1
    `).bind(importId).first<{ id: number; fileName: string; rowCount: number; totalQty: number }>();
    if (!target) return Response.json({ error: "ไม่พบชุดข้อมูลนี้ หรืออาจถูกลบไปแล้ว" }, { status: 404 });
    const activity = await DB.prepare(`
      SELECT
        (SELECT COUNT(*) FROM delivery_tag_scans s INNER JOIN delivery_due_lines d ON d.id = s.due_line_id WHERE d.import_id = ?1) AS scanCount,
        (SELECT COUNT(*) FROM delivery_tag_receipts r INNER JOIN delivery_due_lines d ON d.id = r.due_line_id WHERE d.import_id = ?1) AS receiptCount,
        ((SELECT COUNT(*) FROM stock_allocations a INNER JOIN delivery_due_lines d ON d.id = a.due_line_id WHERE d.import_id = ?1)
          + (SELECT COUNT(*) FROM stock_picks p INNER JOIN delivery_due_lines d ON d.id = p.due_line_id WHERE d.import_id = ?1)) AS stockCount
    `).bind(importId).first<{ scanCount: number; receiptCount: number; stockCount: number }>();
    const scanCount = Number(activity?.scanCount || 0);
    const receiptCount = Number(activity?.receiptCount || 0);
    const stockCount = Number(activity?.stockCount || 0);
    if ((scanCount > 0 || receiptCount > 0 || stockCount > 0) && !body.confirmActivity) {
      return Response.json({
        error: "ชุดข้อมูลนี้มีประวัติการสแกน กรุณายืนยันการลบอีกครั้ง",
        requiresConfirmation: true, scanCount, receiptCount, stockCount,
      }, { status: 409 });
    }
    const restored = await DB.prepare(`
      SELECT stockTagId, sum(qty) AS qty FROM (
        SELECT a.stock_tag_id AS stockTagId, a.qty AS qty
        FROM stock_allocations a
        INNER JOIN delivery_due_lines d ON d.id = a.due_line_id
        WHERE d.import_id = ?1 AND a.status = 'dispatched'
        UNION ALL
        SELECT l.stock_tag_id AS stockTagId, l.qty AS qty
        FROM stock_dispatch_links l
        INNER JOIN delivery_due_lines d ON d.id = l.due_line_id
        WHERE d.import_id = ?1
      ) GROUP BY stockTagId
    `).bind(importId).all<{ stockTagId: number; qty: number }>();
    await DB.batch([
      ...restored.results.map((row) => DB.prepare(`
        UPDATE stock_tags
        SET remaining_qty = min(remaining_qty + ?1, qty),
          status = CASE
            WHEN status IN ('in_stock', 'depleted') AND min(remaining_qty + ?1, qty) > 0 THEN 'in_stock'
            ELSE status
          END
        WHERE id = ?2
      `).bind(Number(row.qty), row.stockTagId)),
      DB.prepare("DELETE FROM stock_dispatch_links WHERE due_line_id IN (SELECT id FROM delivery_due_lines WHERE import_id = ?1)").bind(importId),
      DB.prepare("DELETE FROM stock_picks WHERE due_line_id IN (SELECT id FROM delivery_due_lines WHERE import_id = ?1)").bind(importId),
      DB.prepare("DELETE FROM stock_allocations WHERE due_line_id IN (SELECT id FROM delivery_due_lines WHERE import_id = ?1)").bind(importId),
      DB.prepare("DELETE FROM delivery_tag_scans WHERE due_line_id IN (SELECT id FROM delivery_due_lines WHERE import_id = ?1)").bind(importId),
      DB.prepare("DELETE FROM delivery_tag_receipts WHERE due_line_id IN (SELECT id FROM delivery_due_lines WHERE import_id = ?1)").bind(importId),
      DB.prepare("DELETE FROM delivery_due_lines WHERE import_id = ?1").bind(importId),
      DB.prepare("DELETE FROM delivery_imports WHERE id = ?1").bind(importId),
    ]);
    await writeAuditLog(user, {
      module: "plan", moduleLabel: "แผนส่งงาน (Due)", action: "delete_due_import", actionLabel: "ลบข้อมูลนำเข้า Due",
      entityType: "delivery_import", entityId: importId,
      summary: `ลบไฟล์ ${target.fileName} จำนวน ${target.rowCount} รายการ รวม ${target.totalQty} ชิ้น`,
      details: { ...target, scanCount, receiptCount, stockCount }, before: target,
    }, request);
    return Response.json({ success: true, deleted: target, scanCount, receiptCount, stockCount });
  } catch (error) {
    console.error("due-import DELETE failed", error);
    return Response.json({ error: safeErrorMessage(error, "ลบข้อมูลนำเข้าไม่สำเร็จ") }, { status: 500 });
  }
}
