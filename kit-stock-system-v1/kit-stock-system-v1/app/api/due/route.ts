import { and, desc, eq, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { getCurrentUser, hasPermission, SESSION_COOKIE } from "../../cloudflare-auth";
import { parseDispatchMasterQr } from "../../dispatch-master-qr";
import { getDb } from "../../../db";
import { deliveryDueLines, deliveryImports, deliveryTagReceipts, deliveryTagScans } from "../../../db/schema";
import { getRuntimeEnv } from "../../../runtime/env";
import { writeAuditLog } from "../../audit-log";
import { parseArrangePickQr } from "../../arrange-batch-tag";

const DUE_READ_PERMISSIONS = ["dashboard", "plan", "overdue", "arrange", "dispatch", "exports", "reports", "history"] as const;

function qrDate(value: string) {
  if (!/^\d{8}$/.test(value)) return "";
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

function parseCustomerTag(raw: string) {
  const fields = raw.trim().split("|");
  if (fields.length < 23) throw new Error("QR Tag ไม่ใช่รูปแบบของลูกค้าที่ระบบรองรับ");
  const qty = Number(fields[6]);
  const seq = Number(fields[19]);
  const parsed = {
    rawPayload: raw.trim(),
    doNo: fields[0]?.trim().toUpperCase(),
    tagId: fields[22]?.trim(),
    qty,
    unit: fields[8]?.trim().toUpperCase() || "PC",
    materialCode: fields[10]?.trim().toUpperCase(),
    location: fields[13]?.trim().toUpperCase() || "",
    deliveryDate: qrDate(fields[15]?.trim()),
    line: fields[17]?.trim().toUpperCase() || "",
    shop: fields[18]?.trim().toUpperCase() || "",
    seq,
  };
  if (!parsed.doNo || !parsed.tagId || !parsed.materialCode || !parsed.deliveryDate || !Number.isInteger(qty) || qty <= 0 || !Number.isInteger(seq)) {
    throw new Error("ข้อมูลสำคัญใน QR Tag ไม่ครบ กรุณาตรวจสอบ Tag");
  }
  return parsed;
}

// Compare only the known transition codes. Do not use substring matching:
// the 11-character base must account for the entire code before the suffix.
function customerPartBase(code: string) {
  return /^([A-Z0-9]{11})(?:-F|-1)?$/.exec(code)?.[1];
}

async function bindCustomerTagToMaster(db: D1Database, tag: ReturnType<typeof parseCustomerTag>, masterCode: string) {
  if (tag.materialCode === masterCode) return { ok: true, tag } as const;
  const mismatch = { ok: false, message: `Tag ลูกค้าไม่ตรงกับ Master Sample ${masterCode}` } as const;
  const base = customerPartBase(masterCode);
  if (!base || base !== customerPartBase(tag.materialCode)) return mismatch;

  // The customer QR does not carry a verified customer identity. Never alias
  // across existing Part records, including inactive records with historical tags.
  const { results } = await db.prepare(`
    SELECT material_code AS materialCode, customer, active FROM stock_parts
    WHERE material_code IN (?1, ?2, ?3)
  `).bind(base, `${base}-F`, `${base}-1`).all<{ materialCode: string; customer: string | null; active: number }>();
  if (results.length !== 1) {
    return { ok: false, message: `รหัสหลัก ${base} จับคู่ Part ไม่ได้แบบเดียว กรุณาให้ผู้ดูแลตรวจทะเบียน Part` } as const;
  }
  const [part] = results;
  if (part.materialCode !== masterCode || !part.active || !part.customer?.trim()) return mismatch;
  return { ok: true, tag: { ...tag, materialCode: masterCode, customerMaterialCode: tag.materialCode } } as const;
}

type CustomerTag = ReturnType<typeof parseCustomerTag> & { customerMaterialCode?: string };

function parseInternalTag(raw: string) {
  const value = raw.trim();
  const fields = value.split("|");
  if (fields[0] === "KITSTOCK" && fields[1]) return fields[1].trim().toUpperCase();
  if (/^KITSTK-[A-Z0-9-]+$/i.test(value)) return value.toUpperCase();
  throw new Error("Tag นี้ไม่ใช่ KIT Stock Tag");
}

type DispatchScope = { deliveryDate: string; deliveryTime: string; fact: string };

function dispatchScopeFromPayload(payload: Record<string, unknown>): DispatchScope | null {
  const deliveryDate = String(payload.deliveryDate ?? "").trim().slice(0, 10);
  const deliveryTime = String(payload.deliveryTime ?? "").trim().slice(0, 5);
  const fact = String(payload.fact ?? "").trim().toUpperCase().slice(0, 40);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(deliveryTime) || !fact) return null;
  return { deliveryDate, deliveryTime, fact };
}

function inDispatchScope(row: { deliveryDate: string; deliveryTime: string; fact: string }, scope?: DispatchScope | null) {
  return !scope || (
    row.deliveryDate === scope.deliveryDate
    && (!scope.deliveryTime || row.deliveryTime === scope.deliveryTime)
    && (!scope.fact || row.fact === scope.fact)
  );
}

function dispatchScopeText(scope: DispatchScope) {
  return `${scope.deliveryDate} / รอบ ${scope.deliveryTime || "ทั้งหมด"} / ${scope.fact || "ทุก FAC"}`;
}

async function hasOpenMasterDue(db: D1Database, scope: DispatchScope, materialCode: string) {
  return Boolean(await db.prepare(`
    SELECT 1 FROM delivery_due_lines d
    WHERE d.delivery_date = ?1 AND d.delivery_time = ?2 AND d.fact = ?3 AND d.material_code = ?4
      AND d.req_qty > coalesce((SELECT sum(s.qty) FROM delivery_tag_scans s WHERE s.due_line_id = d.id), 0)
    LIMIT 1
  `).bind(scope.deliveryDate, scope.deliveryTime, scope.fact, materialCode).first());
}

async function selectDispatchMaster(db: D1Database, sessionId: string, scope: DispatchScope, rawPayload: string) {
  const materialCode = parseDispatchMasterQr(rawPayload);
  if (!materialCode) return Response.json({ error: "กรุณาสแกน QR Master Sample จากทะเบียน Part ก่อน" }, { status: 400 });
  const part = await db.prepare("SELECT part_name AS partName FROM stock_parts WHERE material_code = ?1 AND active = 1")
    .bind(materialCode).first<{ partName: string }>();
  if (!part) return Response.json({ error: "ไม่พบ Part ที่ใช้งานในทะเบียน Part สำหรับ Master Sample นี้" }, { status: 404 });
  if (!await hasOpenMasterDue(db, scope, materialCode)) {
    return Response.json({ error: `Part ${materialCode} ไม่มีงานคงเหลือใน Due / รอบ / FAC ที่เลือก` }, { status: 409 });
  }
  const token = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO dispatch_master_sessions (session_id, token, material_code, delivery_date, delivery_time, fact)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(session_id) DO UPDATE SET token = excluded.token, material_code = excluded.material_code,
      delivery_date = excluded.delivery_date, delivery_time = excluded.delivery_time, fact = excluded.fact
  `).bind(sessionId, token, materialCode, scope.deliveryDate, scope.deliveryTime, scope.fact).run();
  return Response.json({ token, materialCode, partName: part.partName }, { headers: { "Cache-Control": "no-store" } });
}

type SelectedKitTag = { pickId: number; stockTagCode: string };

type DispatchPickCandidate = {
  id: number; pickId?: number; dueLineId?: number; stockTagId: number;
  pickedQty: number; dispatchedQty: number; waitingQty?: number;
  pickedByName: string; pickedAt: string; stockTagCode: string;
  materialCode: string; jobNo: string; productionDate: string;
  receivedAt?: string | null;
  arrangeBatchId?: string | null;
};

function selectedKitsFromPayload(payload: Record<string, unknown>): SelectedKitTag[] {
  const rawItems = Array.isArray(payload.selectedKits) ? payload.selectedKits : [payload];
  return rawItems.map((raw) => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      pickId: Number(item.pickId),
      stockTagCode: String(item.stockTagCode ?? "").trim().toUpperCase(),
    };
  }).filter((item) => Number.isSafeInteger(item.pickId) && item.pickId >= 0 && !!item.stockTagCode);
}

// KIT Tag หนึ่งใบแทนหนึ่งงานจัด แต่ Tag เศษอาจใช้รหัสต้นทางซ้ำกันได้
// จึงจับคู่ตามจำนวนครั้งที่ผู้ตรวจยิง และห้ามใช้ pick เดียวซ้ำสองครั้ง
function resolveSelectedPicks<T extends DispatchPickCandidate>(
  candidates: T[], selections: SelectedKitTag[], targetQty?: number,
): T[] {
  let best: T[] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  const walk = (index: number, chosen: T[], used: Set<number>) => {
    if (index >= selections.length) {
      const total = chosen.reduce((sum, item) => sum + Math.max(Number(item.waitingQty ?? (item.pickedQty - item.dispatchedQty)), 0), 0);
      if (targetQty !== undefined && total === targetQty) {
        best = [...chosen];
        bestScore = -1;
        return;
      }
      const score = targetQty === undefined
        ? -total
        : total <= targetQty ? targetQty - total : 1_000_000 + total - targetQty;
      if (score < bestScore) {
        best = [...chosen];
        bestScore = score;
      }
      return;
    }
    if (bestScore === -1) return;
    const selection = selections[index];
    for (const row of candidates) {
      const rowId = Number(row.pickId ?? row.id);
      if (used.has(rowId) || row.stockTagCode !== selection.stockTagCode) continue;
      if (selection.pickId === 0 && row.arrangeBatchId) continue;
      if (selection.pickId > 0 && rowId !== selection.pickId) continue;
      used.add(rowId);
      chosen.push(row);
      walk(index + 1, chosen, used);
      chosen.pop();
      used.delete(rowId);
    }
  };
  walk(0, [], new Set<number>());
  // TypeScript ไม่ติดตามค่าที่ถูกกำหนดจาก recursive closure จึงยืนยันชนิด
  // หลังเดินครบทุกทางเลือกอีกครั้ง
  const resolved = best as T[] | null;
  return resolved || [];
}

async function verifyKitTag(rawPayload: string, scope: DispatchScope, masterMaterialCode: string) {
  const { DB } = getRuntimeEnv();
  if (!DB) throw new Error("ไม่พบการเชื่อมต่อ D1");
  let stockTagCode = "";
  const splitPick = parseArrangePickQr(rawPayload);
  try {
    stockTagCode = splitPick?.sourceTagId ?? parseInternalTag(rawPayload);
  } catch (error) {
    return Response.json({ action: "dispatch_kit_verify", verdict: "bad_tag", message: error instanceof Error ? error.message : "อ่าน KIT Tag ไม่ได้" });
  }
  const rows = await DB.prepare(`
    SELECT p.id AS pickId, p.due_line_id AS dueLineId,
      p.picked_qty - p.dispatched_qty AS waitingQty,
      p.picked_by_name AS pickedByName, p.picked_at AS pickedAt,
      t.id AS stockTagId, t.tag_id AS stockTagCode, t.material_code AS materialCode,
      t.job_no AS jobNo, t.production_date AS productionDate,
      d.do_no AS doNo, d.seq, d.fact, d.line, d.shop,
      d.delivery_date AS deliveryDate, d.delivery_time AS deliveryTime
    FROM stock_picks p
    INNER JOIN stock_tags t ON t.id = p.stock_tag_id
    INNER JOIN delivery_due_lines d ON d.id = p.due_line_id
    WHERE t.tag_id = ?1
      AND ((?5=0 AND p.arrange_batch_id IS NULL) OR (?5=p.id AND EXISTS (
        SELECT 1 FROM arrange_tag_batches b WHERE b.id=p.arrange_batch_id
      )))
      AND p.status IN ('staged', 'partial')
      AND p.picked_qty > p.dispatched_qty
      AND d.delivery_date = ?2
      AND (?3 = '' OR d.delivery_time = ?3)
      AND (?4 = '' OR d.fact = ?4)
    ORDER BY p.id
  `).bind(stockTagCode, scope.deliveryDate, scope.deliveryTime, scope.fact, splitPick?.pickId || 0).all<{
    pickId: number; dueLineId: number; waitingQty: number; pickedByName: string; pickedAt: string;
    stockTagId: number; stockTagCode: string; materialCode: string; jobNo: string;
    productionDate: string; doNo: string; seq: number; fact: string; line: string;
    shop: string; deliveryDate: string; deliveryTime: string;
  }>();
  if (!rows.results.length) {
    return Response.json({ action: "dispatch_kit_verify", verdict: "not_arranged", message: `ไม่พบ KIT Tag ${stockTagCode} ในงานที่จัดรอขายของ ${dispatchScopeText(scope)}` });
  }
  if (rows.results.some((row) => row.materialCode !== masterMaterialCode)) {
    return Response.json({ action: "dispatch_kit_verify", verdict: "wrong_master", message: `KIT Tag ไม่ตรงกับ Master Sample ${masterMaterialCode}` });
  }
  if (rows.results.length > 1) {
    // Tag เศษยังคงใช้รหัส KIT Tag ต้นทาง จึงอาจถูกจัดเข้า Due เดียวกัน
    // มากกว่าหนึ่งครั้งได้ แม้ผู้ใช้เลือกวัน / รอบ / FAC ครบแล้ว ยังไม่ควร
    // เดาว่าเป็น Pick ใดในขั้นตอนนี้ ให้ใช้ pickId = 0 เป็นตัวบอกว่า
    // ต้องเลือก Pick ที่ Due และจำนวนตรงกับ Tag ลูกค้าในขั้นตอนถัดไป
    const first = rows.results[0];
    return Response.json({
      action: "dispatch_kit_verify", verdict: "ready",
      message: `พบ KIT Tag ที่จัดไว้ ${rows.results.length} รายการ ระบบจะจับคู่จาก Tag ลูกค้า`,
      kit: {
        ...first,
        pickId: 0,
        waitingQty: rows.results.reduce((sum, row) => sum + Number(row.waitingQty || 0), 0),
        candidateCount: rows.results.length,
      },
    });
  }
  return Response.json({ action: "dispatch_kit_verify", verdict: "ready", message: "พบ KIT Tag ที่จัดงานแล้ว กรุณาสแกน Tag ลูกค้า", kit: rows.results[0] });
}

async function resolveCustomerDue(tag: CustomerTag, scope?: DispatchScope | null) {
  const db = getDb();
  if (tag.customerMaterialCode && !scope) return { matches: [], matchMode: "none" };
  const exact = await db.select().from(deliveryDueLines).where(and(
    eq(deliveryDueLines.doNo, tag.doNo),
    eq(deliveryDueLines.materialCode, tag.materialCode),
    eq(deliveryDueLines.seq, tag.seq),
    eq(deliveryDueLines.deliveryDate, tag.deliveryDate),
    eq(deliveryDueLines.line, tag.line),
    eq(deliveryDueLines.shop, tag.shop),
    tag.customerMaterialCode && scope ? eq(deliveryDueLines.deliveryTime, scope.deliveryTime) : undefined,
    tag.customerMaterialCode && scope ? eq(deliveryDueLines.fact, scope.fact) : undefined,
  )).limit(20);
  const scopedExact = exact.filter((row) => inDispatchScope(row, scope));
  // An alias can only match one exact Due in the selected round. Do not
  // apply the legacy fallbacks for incomplete or historically misdated plans.
  if (tag.customerMaterialCode) return { matches: scopedExact, matchMode: "exact" };
  if (scopedExact.length === 1) return { matches: scopedExact, matchMode: "exact" };

  // ไฟล์ Due และ QR ลูกค้าบางรุ่นเขียน DO / Line / Shop ต่างรูปแบบกัน
  // แต่ Part + Seq + Delivery Date เป็นกุญแจงานเดียวกัน จึงใช้เป็นตัวสำรอง
  const fallback = exact.length ? exact : await db.select().from(deliveryDueLines).where(and(
    eq(deliveryDueLines.materialCode, tag.materialCode),
    eq(deliveryDueLines.seq, tag.seq),
    eq(deliveryDueLines.deliveryDate, tag.deliveryDate),
  )).limit(20);
  let candidates = fallback.filter((row) => inDispatchScope(row, scope));
  if (candidates.length === 1) return { matches: candidates, matchMode: "part_seq_date" };

  // รองรับข้อมูลเก่าที่ถูกนำเข้าวัน/เดือนสลับกัน เช่น QR = 2026-09-02
  // แต่ Due เดิมถูกเก็บเป็น 2026-02-09
  if (!candidates.length) {
    const dateParts = tag.deliveryDate.split("-");
    const swappedDate = dateParts.length === 3 && Number(dateParts[1]) <= 12 && Number(dateParts[2]) <= 12
      ? `${dateParts[0]}-${dateParts[2]}-${dateParts[1]}`
      : "";
    if (swappedDate && swappedDate !== tag.deliveryDate) {
      const swapped = await db.select().from(deliveryDueLines).where(and(
        eq(deliveryDueLines.materialCode, tag.materialCode),
        eq(deliveryDueLines.seq, tag.seq),
        eq(deliveryDueLines.deliveryDate, swappedDate),
      )).limit(20);
      const scopedSwapped = swapped.filter((row) => inDispatchScope(row, scope));
      if (scopedSwapped.length === 1) return { matches: scopedSwapped, matchMode: "swapped_date" };
      if (scopedSwapped.length) candidates = scopedSwapped;
    }
  }

  const { DB } = getRuntimeEnv();
  if (DB && candidates.length > 1) {
    const candidateIds = new Set(candidates.map((row) => Number(row.id)));
    const stagedIds = await DB.prepare(`
      SELECT DISTINCT d.id
      FROM delivery_due_lines d
      INNER JOIN stock_picks p ON p.due_line_id = d.id
      INNER JOIN stock_tags t ON t.id = p.stock_tag_id
      WHERE d.material_code = ?1 AND d.seq = ?2
        AND t.material_code = ?1
        AND p.status IN ('staged', 'partial') AND p.picked_qty > p.dispatched_qty
    `).bind(tag.materialCode, tag.seq).all<{ id: number }>();
    const stagedMatches = (stagedIds.results || [])
      .map((row) => Number(row.id))
      .filter((id) => candidateIds.has(id));
    if (stagedMatches.length === 1) {
      const selected = candidates.filter((row) => Number(row.id) === stagedMatches[0]);
      return { matches: selected, matchMode: "staged_candidate" };
    }
  }

  // ทางเลือกสุดท้าย: ถ้า Part + Seq นี้มีงานจัดรอขายเพียง Due เดียว
  // ให้ใช้ Due นั้น แม้วันที่ในข้อมูลเก่าจะสลับกัน
  if (DB && !candidates.length) {
    const staged = await DB.prepare(`
      SELECT DISTINCT d.id
      FROM delivery_due_lines d
      INNER JOIN stock_picks p ON p.due_line_id = d.id
      INNER JOIN stock_tags t ON t.id = p.stock_tag_id
      WHERE d.material_code = ?1 AND d.seq = ?2 AND t.material_code = ?1
        AND p.status IN ('staged', 'partial') AND p.picked_qty > p.dispatched_qty
    `).bind(tag.materialCode, tag.seq).all<{ id: number }>();
    const stagedRows = staged.results || [];
    if (stagedRows.length === 1) {
      const [stagedRow] = stagedRows;
      const selectedId = Number(stagedRow?.id);
      const selected = await db.select().from(deliveryDueLines).where(eq(deliveryDueLines.id, selectedId)).limit(1);
      const scopedSelected = selected.filter((row) => inDispatchScope(row, scope));
      if (scopedSelected.length) return { matches: scopedSelected, matchMode: "unique_staged_part_seq" };
    }
  }

  return { matches: candidates, matchMode: candidates.length ? "ambiguous" : "none" };
}

// ตรวจชิ้นงานก่อนขายออก: จับคู่ Tag ลูกค้ากับ Due ด้วยตรรกะเดียวกับการขายออก
// แต่ "อ่านอย่างเดียว" ไม่แตะ Stock หรือ Due — ให้ผู้ตรวจเทียบรูป master กับของจริง
// ในกล่องก่อน แล้วจึงไปกดขายออกจริง คืน verdict เสมอ (ไม่ throw) เพื่อบอกสาเหตุ
// ที่หน้าจอได้ครบทุกกรณี
async function verifyCustomerTag(rawPayload: string, scope?: DispatchScope | null, selectedKits: SelectedKitTag[] = [], masterMaterialCode?: string) {
  const { DB } = getRuntimeEnv();
  if (!DB) throw new Error("ไม่พบการเชื่อมต่อ D1");
  const db = getDb();

  let tag: CustomerTag;
  try {
    tag = parseCustomerTag(rawPayload);
  } catch (error) {
    return Response.json({ action: "verify", verdict: "bad_tag", message: error instanceof Error ? error.message : "อ่าน Tag ไม่ได้" });
  }

  if (masterMaterialCode) {
    const matched = await bindCustomerTagToMaster(DB, tag, masterMaterialCode);
    if (!matched.ok) return Response.json({ action: "verify", verdict: "bad_tag", tag, message: matched.message });
    tag = matched.tag;
  }
  const part = await DB.prepare("SELECT part_name AS partName, customer FROM stock_parts WHERE material_code = ?1 LIMIT 1")
    .bind(tag.materialCode).first<{ partName: string; customer: string }>();
  const image = await DB.prepare("SELECT 1 AS ok FROM part_master_images WHERE material_code = ?1 LIMIT 1")
    .bind(tag.materialCode).first<{ ok: number }>();
  const master = { materialCode: tag.materialCode, partName: part?.partName || "", customer: part?.customer || "", hasImage: !!image };

  const dup = await db.select({ id: deliveryTagScans.id }).from(deliveryTagScans)
    .where(eq(deliveryTagScans.tagId, tag.tagId)).limit(1);
  if (dup.length) {
    return Response.json({ action: "verify", verdict: "already", tag, master, message: "Tag นี้ถูกสแกนส่งออกและตัดยอดไปแล้ว" });
  }


  const { matches, matchMode } = await resolveCustomerDue(tag, scope);
  if (!matches.length) {
    const selected = scope ? ` ในขอบเขต ${dispatchScopeText(scope)}` : "";
    return Response.json({ action: "verify", verdict: "no_due", tag, master, message: `ไม่พบ Due ที่ตรงกับ ${tag.materialCode} / Seq ${tag.seq} / ${tag.deliveryDate}${selected}` });
  }
  if (matches.length > 1) {
    return Response.json({ action: "verify", verdict: "ambiguous", tag, master, message: "พบ Due ซ้ำมากกว่า 1 รายการ กรุณาให้ผู้ดูแลตรวจไฟล์นำเข้า" });
  }
  const due = matches[0];

  const [currentRow] = await db.select({ total: sql<number>`coalesce(sum(${deliveryTagScans.qty}), 0)` })
    .from(deliveryTagScans).where(eq(deliveryTagScans.dueLineId, due.id));
  const alreadyQty = Number(currentRow?.total ?? 0);
  const remainingDue = Math.max(due.reqQty - alreadyQty, 0);

  // งานจัดอาจถูกผูกกับ Due แถวอื่นของงานเดียวกัน (เช่น Seq แยกหลายบรรทัด
  // หรือมีการนำเข้าแผนซ้ำ) จึงนับแถวตรงก่อน และยอมรับแถวร่วมที่มี
  // DO / Part / วันที่ / โรงงาน / Line / Shop เดียวกัน โดยไม่ปะปนงานอื่น
  const stagedRow = await DB.prepare(`
    SELECT coalesce(sum(p.picked_qty - p.dispatched_qty), 0) AS avail
    FROM stock_picks p
    INNER JOIN delivery_due_lines pd ON pd.id = p.due_line_id
    INNER JOIN stock_tags t ON t.id = p.stock_tag_id
    WHERE p.status IN ('staged', 'partial') AND p.picked_qty > p.dispatched_qty
      AND t.material_code = ?2
      AND (
        p.due_line_id = ?1 OR (
          pd.do_no = ?3 AND pd.material_code = ?2 AND pd.delivery_date = ?4
          AND pd.fact = ?5 AND pd.line = ?6 AND pd.shop = ?7
        )
      )
  `).bind(due.id, due.materialCode, due.doNo, due.deliveryDate, due.fact, due.line, due.shop)
    .first<{ avail: number }>();
  let stagedAvail = Number(stagedRow?.avail ?? 0);

  const dueInfo = {
    id: due.id, doNo: due.doNo, seq: due.seq, materialCode: due.materialCode,
    materialDescription: due.materialDescription, fact: due.fact, line: due.line,
    shop: due.shop, site: due.site, reqQty: due.reqQty,
    deliveryDate: matchMode === "swapped_date" ? tag.deliveryDate : due.deliveryDate, deliveryTime: due.deliveryTime,
    alreadyQty, remainingDue,
    projectedQty: alreadyQty + tag.qty,
    remainingAfter: Math.max(due.reqQty - (alreadyQty + tag.qty), 0),
  };

  let pairedKit: Record<string, unknown> | null = null;
  let pairedKits: Record<string, unknown>[] = [];
  if (selectedKits.length) {
    const pairRows = await DB.prepare(`
      SELECT p.id, p.id AS pickId, p.due_line_id AS dueLineId,
        p.arrange_batch_id AS arrangeBatchId,
        p.picked_qty AS pickedQty, p.dispatched_qty AS dispatchedQty,
        p.picked_qty - p.dispatched_qty AS waitingQty,
        p.picked_by_name AS pickedByName, p.picked_at AS pickedAt,
        t.id AS stockTagId, t.tag_id AS stockTagCode, t.material_code AS materialCode,
        t.job_no AS jobNo, t.production_date AS productionDate, t.received_at AS receivedAt
      FROM stock_picks p
      INNER JOIN stock_tags t ON t.id = p.stock_tag_id
      WHERE p.due_line_id = ?1 AND t.material_code = ?2
        AND (p.arrange_batch_id IS NULL OR EXISTS (SELECT 1 FROM arrange_tag_batches b WHERE b.id=p.arrange_batch_id))
        AND p.status IN ('staged', 'partial') AND p.picked_qty > p.dispatched_qty
      ORDER BY p.id
      LIMIT 100
    `).bind(due.id, due.materialCode).all<{
      id: number; pickId: number; dueLineId: number; pickedQty: number; dispatchedQty: number;
      waitingQty: number; pickedByName: string; pickedAt: string; stockTagId: number;
      stockTagCode: string; materialCode: string; jobNo: string; productionDate: string;
      receivedAt: string | null;
    }>();
    const pairs = resolveSelectedPicks(pairRows.results || [], selectedKits, Number(tag.qty));
    if (pairs.length !== selectedKits.length) {
      return Response.json({ action: "verify", verdict: "pair_mismatch", tag, master, due: dueInfo, message: "KIT Tag ที่ยิงเพิ่มไม่ตรงกับ Part / Due / รอบ / FAC ของ Tag ลูกค้า หรือถูกใช้ไปแล้ว" });
    }
    pairedKits = pairs;
    pairedKit = pairs[0] || null;
    stagedAvail = pairs.reduce((sum, row) => sum + Number(row.waitingQty || 0), 0);
    if (stagedAvail > Number(tag.qty)) {
      return Response.json({ action: "verify", verdict: "pair_mismatch", tag, master, due: dueInfo, stagedAvail, pairedKit, pairedKits, message: `จำนวน KIT Tag รวมเกิน Tag ลูกค้า: KIT รวม ${stagedAvail} ชิ้น แต่ Tag ลูกค้ามี ${tag.qty} ชิ้น` });
    }
    if (stagedAvail < Number(tag.qty)) {
      if (alreadyQty + tag.qty > due.reqQty) {
        return Response.json({ action: "verify", verdict: "over", tag, master, due: dueInfo, stagedAvail, pairedKit, pairedKits, message: `จำนวนเกิน Due: รับได้อีก ${remainingDue} ชิ้น แต่ Tag นี้มี ${tag.qty} ชิ้น` });
      }
      return Response.json({
        action: "verify", verdict: "need_more_kit", tag, master, due: dueInfo,
        stagedAvail, pairedKit, pairedKits,
        missingQty: Number(tag.qty) - stagedAvail,
        message: `KIT Tag รวม ${stagedAvail} จาก ${tag.qty} ชิ้น ยังขาด ${Number(tag.qty) - stagedAvail} ชิ้น กรุณายิง KIT Tag เพิ่ม`,
      });
    }
  }

  let verdict = "ready";
  let message = "ตรงกับงานที่ต้องส่งออก — เทียบรูปกับของจริงแล้วขายออกได้เลย";
  if (alreadyQty + tag.qty > due.reqQty) {
    verdict = "over";
    message = `จำนวนเกิน Due: รับได้อีก ${remainingDue} ชิ้น แต่ Tag นี้มี ${tag.qty} ชิ้น`;
  } else if (stagedAvail < tag.qty) {
    verdict = "short";
    message = `งานที่จัดรอไว้ไม่พอ: ต้องใช้ ${tag.qty} ชิ้น แต่จัดรอขายไว้ ${stagedAvail} ชิ้น`;
  } else if (!master.hasImage) {
    verdict = "ready_noimg";
    message = "ตรงกับงานที่ต้องส่งออก แต่ยังไม่มีรูป master ให้เทียบ — เพิ่มรูปได้ที่หน้าทะเบียน Part";
  }

  return Response.json({ action: "verify", verdict, message, tag, master, due: dueInfo, stagedAvail, pairedKit, pairedKits, matchMode });
}

export async function GET() {
  try {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401 });
    if (!DUE_READ_PERMISSIONS.some((permission) => hasPermission(user, permission))) return Response.json({ error: "บัญชีนี้ไม่มีสิทธิ์ดูข้อมูล Due" }, { status: 403 });
    const db = getDb();
    const dues = await db.select({
      id: deliveryDueLines.id,
      importId: deliveryDueLines.importId,
      doNo: deliveryDueLines.doNo,
      seq: deliveryDueLines.seq,
      materialCode: deliveryDueLines.materialCode,
      materialDescription: deliveryDueLines.materialDescription,
      site: deliveryDueLines.site,
      fact: deliveryDueLines.fact,
      line: deliveryDueLines.line,
      shop: deliveryDueLines.shop,
      reqQty: deliveryDueLines.reqQty,
      deliveryDate: deliveryDueLines.deliveryDate,
      deliveryTime: deliveryDueLines.deliveryTime,
      status: deliveryDueLines.status,
      scannedQty: sql<number>`coalesce(sum(${deliveryTagScans.qty}), 0)`,
      tagCount: sql<number>`count(${deliveryTagScans.id})`,
      arrangedQty: sql<number>`coalesce((
        select sum(picked_qty - dispatched_qty)
        from stock_picks
        where due_line_id = ${deliveryDueLines.id}
          and status in ('staged', 'partial')
      ), 0)`,
    }).from(deliveryDueLines)
      .leftJoin(deliveryTagScans, eq(deliveryTagScans.dueLineId, deliveryDueLines.id))
      .groupBy(deliveryDueLines.id)
      .orderBy(deliveryDueLines.deliveryDate, deliveryDueLines.deliveryTime, deliveryDueLines.fact, deliveryDueLines.materialCode);

    const imports = await db.select().from(deliveryImports).orderBy(desc(deliveryImports.id)).limit(20);
    const scans = await db.select({
      id: deliveryTagScans.id,
      dueLineId: deliveryTagScans.dueLineId,
      tagId: deliveryTagScans.tagId,
      qty: deliveryTagScans.qty,
      unit: deliveryTagScans.unit,
      location: deliveryTagScans.location,
      scannedByName: deliveryTagScans.scannedByName,
      createdAt: deliveryTagScans.createdAt,
      materialCode: deliveryDueLines.materialCode,
      fact: deliveryDueLines.fact,
      deliveryDate: deliveryDueLines.deliveryDate,
      deliveryTime: deliveryDueLines.deliveryTime,
    }).from(deliveryTagScans)
      .innerJoin(deliveryDueLines, eq(deliveryTagScans.dueLineId, deliveryDueLines.id))
      .orderBy(desc(deliveryTagScans.id)).limit(100);
    const receipts = await db.select({
      id: deliveryTagReceipts.id, dueLineId: deliveryTagReceipts.dueLineId, tagId: deliveryTagReceipts.tagId,
      qty: deliveryTagReceipts.qty, unit: deliveryTagReceipts.unit, location: deliveryTagReceipts.location,
      receivedByName: deliveryTagReceipts.receivedByName, createdAt: deliveryTagReceipts.createdAt,
      materialCode: deliveryDueLines.materialCode, fact: deliveryDueLines.fact,
    }).from(deliveryTagReceipts)
      .innerJoin(deliveryDueLines, eq(deliveryTagReceipts.dueLineId, deliveryDueLines.id))
      .orderBy(desc(deliveryTagReceipts.id)).limit(100);
    return Response.json({ dues, imports, scans, receipts });
  } catch (error) {
    console.error("due GET failed", error);
    return Response.json({ error: "โหลดข้อมูล Due ไม่สำเร็จ" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401 });
    if (!hasPermission(user, "dispatch")) return Response.json({ error: "บัญชีนี้ไม่มีสิทธิ์ตรวจและขายออก" }, { status: 403 });
    const payload = await request.json() as Record<string, unknown> & { rawPayload?: string; mode?: string };
    if (payload.mode === "verify") return await verifyCustomerTag(payload.rawPayload ?? "");
    const dispatchScope = dispatchScopeFromPayload(payload);
    if (!dispatchScope) return Response.json({ error: "กรุณาเลือกวันที่ Due รอบส่งงาน และ FAC ให้ครบก่อนสแกน" }, { status: 400 });
    const sessionId = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!sessionId) return Response.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401 });
    const dispatchDb = getRuntimeEnv().DB;
    if (!dispatchDb) throw new Error("ไม่พบการเชื่อมต่อ D1");
    if (payload.mode === "dispatch_master_verify") {
      if (!hasPermission(user, "dispatch-edit")) return Response.json({ error: "บัญชีนี้ไม่มีสิทธิ์สแกน Master Sample เพื่อขายออก" }, { status: 403 });
      return await selectDispatchMaster(dispatchDb, sessionId, dispatchScope, payload.rawPayload ?? "");
    }
    const masterToken = typeof payload.masterToken === "string" ? payload.masterToken : "";
    const master = masterToken && await dispatchDb.prepare(`
      SELECT m.material_code AS materialCode FROM dispatch_master_sessions m
      INNER JOIN stock_parts p ON p.material_code = m.material_code AND p.active = 1
      WHERE m.session_id = ?1 AND m.token = ?2 AND m.delivery_date = ?3 AND m.delivery_time = ?4 AND m.fact = ?5
    `).bind(sessionId, masterToken, dispatchScope.deliveryDate, dispatchScope.deliveryTime, dispatchScope.fact).first<{ materialCode: string }>();
    if (!master) return Response.json({ code: "master_required", error: "กรุณาสแกน Master Sample สำหรับ Due / รอบ / FAC นี้ก่อน" }, { status: 409 });
    if (!await hasOpenMasterDue(dispatchDb, dispatchScope, master.materialCode)) {
      return Response.json({ code: "master_exhausted", error: `Part ${master.materialCode} ไม่มีงานคงเหลือในรอบนี้ กรุณาสแกน Master Sample ตัวใหม่` }, { status: 409 });
    }
    if (payload.mode === "dispatch_kit_verify") return await verifyKitTag(payload.rawPayload ?? "", dispatchScope, master.materialCode);
    const selectedKits = selectedKitsFromPayload(payload);
    if (!selectedKits.length) {
      return Response.json({ error: "กรุณาสแกน KIT Tag ที่จัดงานแล้วก่อนสแกน Tag ลูกค้า" }, { status: 400 });
    }
    if (payload.mode === "dispatch_verify") return await verifyCustomerTag(payload.rawPayload ?? "", dispatchScope, selectedKits, master.materialCode);
    if (!hasPermission(user, "dispatch-edit")) return Response.json({ error: "บัญชีนี้ดูข้อมูลได้ แต่ไม่มีสิทธิ์ขายออกและตัดยอด" }, { status: 403 });
    const matched = await bindCustomerTagToMaster(dispatchDb, parseCustomerTag(payload.rawPayload ?? ""), master.materialCode);
    if (!matched.ok) return Response.json({ error: matched.message }, { status: 409 });
    const tag: CustomerTag = matched.tag;
    const db = getDb();
    const duplicate = await db.select({ id: deliveryTagScans.id }).from(deliveryTagScans)
      .where(eq(deliveryTagScans.tagId, tag.tagId)).limit(1);
    if (duplicate.length) return Response.json({ error: "Tag นี้ถูกผู้ตรวจสแกนส่งออกและตัดยอดแล้ว" }, { status: 409 });


    const { matches, matchMode } = await resolveCustomerDue(tag, dispatchScope);
    if (!matches.length) {
      return Response.json({ error: `ไม่พบ Due ที่ตรงกับ ${tag.materialCode} / Seq ${tag.seq} / ${tag.deliveryDate} ในขอบเขต ${dispatchScopeText(dispatchScope)}` }, { status: 404 });
    }
    if (matches.length > 1) {
      return Response.json({ error: "พบ Due ซ้ำมากกว่า 1 รายการ กรุณาให้ผู้ดูแลตรวจไฟล์นำเข้า" }, { status: 409 });
    }
    const matchedDue = matches[0];
    let due = matchedDue;
    if (matchMode === "swapped_date" && matchedDue.deliveryDate !== tag.deliveryDate) {
      const [year, month, day] = matchedDue.deliveryDate.split("-");
      const swappedDate = year && month && day ? `${year}-${day}-${month}` : "";
      if (swappedDate === tag.deliveryDate) {
        await db.update(deliveryDueLines).set({ deliveryDate: tag.deliveryDate })
          .where(eq(deliveryDueLines.id, matchedDue.id));
        due = { ...matchedDue, deliveryDate: tag.deliveryDate };
        // เดิมการแก้วันที่ Due (กรณีวัน/เดือนสลับในไฟล์นำเข้า) ทำแบบเงียบ ๆ ไม่มีร่องรอย
        // บันทึก audit ไว้ให้ตรวจย้อนหลังได้ว่าใคร/เมื่อไร แก้จากค่าใดเป็นค่าใด
        await writeAuditLog(user, {
          module: "dispatch", moduleLabel: "ตรวจและขายออก",
          action: "correct_due_date", actionLabel: "แก้วันที่ Due (วัน/เดือนสลับ)",
          entityType: "delivery_due_line", entityId: matchedDue.id,
          summary: `แก้วันที่ Due ${matchedDue.materialCode} จาก ${matchedDue.deliveryDate} เป็น ${tag.deliveryDate} (ให้ตรงกับ Tag ลูกค้า ${tag.tagId})`,
          before: { deliveryDate: matchedDue.deliveryDate },
          after: { deliveryDate: tag.deliveryDate },
        }, request);
      }
    }
    const [currentRow] = await db.select({ total: sql<number>`coalesce(sum(${deliveryTagScans.qty}), 0)` })
      .from(deliveryTagScans).where(eq(deliveryTagScans.dueLineId, due.id));
    const currentQty = Number(currentRow?.total ?? 0);
    if (currentQty + tag.qty > due.reqQty) {
      return Response.json({ error: `จำนวนใน Tag ทำให้เกิน Due: คงเหลือ ${Math.max(due.reqQty - currentQty, 0)} ชิ้น แต่ Tag มี ${tag.qty} ชิ้น` }, { status: 409 });
    }
    const { DB } = getRuntimeEnv();
    if (!DB) throw new Error("ไม่พบการเชื่อมต่อ D1");
    const staged = await DB.prepare(`
      SELECT p.id, p.stock_tag_id AS stockTagId, p.picked_qty AS pickedQty,
        p.arrange_batch_id AS arrangeBatchId,
        p.dispatched_qty AS dispatchedQty, p.picked_by_name AS pickedByName,
        p.picked_at AS pickedAt, t.tag_id AS stockTagCode,
        t.material_code AS materialCode, t.job_no AS jobNo,
        t.production_date AS productionDate, t.received_at AS receivedAt
      FROM stock_picks p
      INNER JOIN stock_tags t ON t.id = p.stock_tag_id
      WHERE p.due_line_id = ?1
        AND (p.arrange_batch_id IS NULL OR EXISTS (SELECT 1 FROM arrange_tag_batches b WHERE b.id=p.arrange_batch_id))
        AND p.status IN ('staged', 'partial') AND p.picked_qty > p.dispatched_qty
        AND t.material_code = ?2
      ORDER BY p.id
      LIMIT 100
    `).bind(due.id, due.materialCode).all<{
      id: number; stockTagId: number; pickedQty: number; dispatchedQty: number;
      pickedByName: string; pickedAt: string; stockTagCode: string; materialCode: string;
      jobNo: string; productionDate: string; receivedAt: string | null;
    }>();
    const selectedPicks = resolveSelectedPicks(staged.results || [], selectedKits, Number(tag.qty));
    if (selectedPicks.length !== selectedKits.length) {
      return Response.json({ error: "KIT Tag ที่สแกนไม่ตรงกับ Due นี้ ถูกใช้ไปแล้ว หรือมีรายการซ้ำ กรุณาสแกนใหม่" }, { status: 409 });
    }
    const selectedWaitingQty = selectedPicks.reduce(
      (sum, pick) => sum + Math.max(Number(pick.pickedQty) - Number(pick.dispatchedQty), 0), 0,
    );
    if (selectedWaitingQty !== Number(tag.qty)) {
      const missing = Number(tag.qty) - selectedWaitingQty;
      const detail = missing > 0 ? `ยังขาด ${missing} ชิ้น` : `เกิน ${Math.abs(missing)} ชิ้น`;
      return Response.json({ error: `จำนวน KIT Tag รวม ${selectedWaitingQty} ชิ้น ไม่ตรงกับ Tag ลูกค้า ${tag.qty} ชิ้น (${detail})` }, { status: 409 });
    }
    let needed = tag.qty;
    const consumed: Array<(typeof staged.results)[number] & { qty: number }> = [];
    for (const pick of selectedPicks) {
      const available = Math.max(Number(pick.pickedQty) - Number(pick.dispatchedQty), 0);
      if (!available) continue;
      const qty = Math.min(available, needed);
      consumed.push({ ...pick, qty });
      needed -= qty;
      if (!needed) break;
    }
    if (needed > 0) {
      return Response.json({
        error: `งานที่ผู้จัดเตรียมไว้ไม่ครบ Tag ลูกค้า: ต้องการ ${tag.qty} ชิ้น แต่จัดรอไว้ ${tag.qty - needed} ชิ้น`,
      }, { status: 409 });
    }
    const scannedQty = currentQty + tag.qty;
    const status = scannedQty === due.reqQty ? "completed" : scannedQty > due.reqQty ? "over" : "partial";
    try {
      await DB.batch([
        // เขียน Traceability ก่อนโดยตรวจยอดปัจจุบันซ้ำภายใน transaction เดียวกัน
        // scalar subquery จะคืน NULL และชน NOT NULL constraint หากอีกเครื่องตัดยอดไปก่อน
        // ทำให้ D1 rollback ทั้ง batch แทนการบันทึกขายออกเพียงบางส่วน
        ...consumed.map((item) => DB.prepare(`INSERT INTO stock_dispatch_links
          (customer_tag_id, pick_id, due_line_id, stock_tag_id, qty,
           dispatched_by_name, dispatched_by_code, dispatched_at)
          VALUES (
            ?1, ?2, ?3,
            (SELECT t.id
             FROM stock_picks p
             INNER JOIN stock_tags t ON t.id = p.stock_tag_id
             INNER JOIN delivery_due_lines d ON d.id = ?3
             WHERE p.id = ?2 AND p.stock_tag_id = ?4
               AND (p.arrange_batch_id IS NULL OR EXISTS (SELECT 1 FROM arrange_tag_batches b WHERE b.id=p.arrange_batch_id))
               AND p.status IN ('staged', 'partial')
               AND p.picked_qty - p.dispatched_qty >= ?5
               AND t.remaining_qty >= ?5
               AND NOT EXISTS (SELECT 1 FROM delivery_tag_scans s WHERE s.tag_id = ?1)
               AND d.req_qty - coalesce((
                 SELECT sum(s.qty) FROM delivery_tag_scans s WHERE s.due_line_id = d.id
               ), 0) >= ?6
             LIMIT 1),
            ?5, ?7, ?8, CURRENT_TIMESTAMP
          )`)
          .bind(tag.tagId, item.id, due.id, item.stockTagId, item.qty, tag.qty, user.displayName, user.employeeCode)),
        ...consumed.map((item) => DB.prepare(`UPDATE stock_tags SET
          remaining_qty = remaining_qty - ?1,
          status = CASE WHEN remaining_qty - ?1 <= 0 THEN 'depleted' ELSE 'in_stock' END
          WHERE id = ?2 AND remaining_qty >= ?1`).bind(item.qty, item.stockTagId)),
        ...consumed.map((item) => DB.prepare(`UPDATE stock_picks SET
          dispatched_qty = dispatched_qty + ?1,
          status = CASE WHEN dispatched_qty + ?1 >= picked_qty THEN 'dispatched' ELSE 'partial' END,
          updated_at = CURRENT_TIMESTAMP
          WHERE id = ?2 AND picked_qty - dispatched_qty >= ?1`).bind(item.qty, item.id)),
        DB.prepare(`INSERT INTO delivery_tag_scans
          (due_line_id, tag_id, raw_payload, qty, unit, location, scanned_by_name, scanned_by_email, created_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, CURRENT_TIMESTAMP)`)
          .bind(due.id, tag.tagId, tag.rawPayload, tag.qty, tag.unit, tag.location, user.displayName, user.email),
        DB.prepare("UPDATE delivery_due_lines SET status = ?1 WHERE id = ?2").bind(status, due.id),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/UNIQUE|NOT NULL|constraint/i.test(message)) {
        return Response.json({
          error: "ยอด Stock หรืองานที่จัดไว้มีการเปลี่ยนแปลงจากอีกเครื่อง หรือ Tag นี้ถูกขายออกแล้ว กรุณารีเฟรชและสแกนใหม่",
        }, { status: 409 });
      }
      throw error;
    }
    await writeAuditLog(user, {
      module: "dispatch", moduleLabel: "ตรวจและขายออก", action: "dispatch_stock", actionLabel: "ตรวจและขายออก",
      entityType: "customer_tag", entityId: tag.tagId,
      summary: `ขายออก Tag ${tag.tagId} · ${tag.materialCode} จำนวน ${tag.qty} ${tag.unit}`,
      details: { customerTagId: tag.tagId, materialCode: tag.materialCode, ...(tag.customerMaterialCode ? { customerMaterialCode: tag.customerMaterialCode } : {}), qty: tag.qty, unit: tag.unit, dueLineId: due.id, deliveryDate: due.deliveryDate, selectedScope: dispatchScope, stockTags: consumed.map((item) => ({ tagId: item.stockTagCode, qty: item.qty })) },
    }, request);
    return Response.json({
      action: "dispatched", tag,
      stockAllocations: consumed.map((item) => ({
        stockTagId: item.stockTagId, stockTagCode: item.stockTagCode, qty: item.qty,
        jobNo: item.jobNo, productionDate: item.productionDate, receivedAt: item.receivedAt,
        pickedByName: item.pickedByName, pickedAt: item.pickedAt,
      })),
      due: { ...due, status, scannedQty, remainingQty: Math.max(due.reqQty - scannedQty, 0), projectedQty: scannedQty, remainingAfter: Math.max(due.reqQty - scannedQty, 0), projectedStatus: status },
    }, { status: 201 });
  } catch (error) {
    // เก็บ error จริงไว้ที่ Workers Logs แต่ไม่ส่งข้อความ D1 ดิบ (ชื่อตาราง/constraint)
    // กลับหาผู้ใช้ ยังคงข้อความที่ระบบตั้งใจโยนเอง (เช่น QR ผิดรูปแบบ) ให้แสดงได้ตามเดิม
    console.error("due POST failed", error);
    const raw = error instanceof Error ? error.message : "";
    const safeMessage = raw && !/D1_|SQLITE|no such|constraint|syntax error|UNIQUE|NOT NULL/i.test(raw)
      ? raw : "ตัดยอด Tag ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง";
    return Response.json({ error: safeMessage }, { status: 500 });
  }
}
