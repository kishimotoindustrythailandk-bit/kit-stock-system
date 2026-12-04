import { getCurrentUser, hasPermission, type CloudUser } from "../../cloudflare-auth";
import { getRuntimeEnv } from "../../../runtime/env";
import { createSplitLabels, type SplitTagLabel } from "../../split-tag-label";
import { AVAILABLE_STOCK_SQL } from "../../stock-quantities";
import { MAX_ARRANGE_BATCH_PICKS, validArrangeBatchId } from "../../arrange-batch-tag";
import type { RoundScope } from "../../dispatch-round-progress";

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const canRead = (user: CloudUser) => hasPermission(user, "arrange");
const readableOwner = (user: CloudUser, owner: string) => owner === user.employeeCode || user.role === "admin";
const stockSelect = `SELECT tag.id, tag.tag_id AS tagId, tag.material_code AS materialCode, tag.job_no AS jobNo,
  tag.production_date AS productionDate, tag.remaining_qty AS remainingQty, tag.status,
  coalesce(m.part_name,'') AS partName, coalesce(m.customer,'') AS customer, coalesce(m.location,'') AS location,
  ${AVAILABLE_STOCK_SQL} AS availableQty,
  (SELECT max(p.id) FROM stock_picks p WHERE p.stock_tag_id = tag.id) AS latestPickId
  FROM stock_tags tag LEFT JOIN stock_parts m ON m.material_code=tag.material_code`;
const stockSql = stockSelect + " WHERE tag.id=?1";
type Source = { id: number; tagId: string; materialCode: string; jobNo: string; productionDate: string; remainingQty: number;
  status: string; partName: string; customer: string; location: string; availableQty: number; latestPickId: number | null };
type Saved = { id: string; stockTagId: number; lastPickId: number; ownerCode: string; labelsJson: string; issuedAt: string };
const issuedSql = `SELECT id, stock_tag_id AS stockTagId, last_pick_id AS lastPickId, owner_code AS ownerCode,
  labels_json AS labelsJson, issued_at AS issuedAt FROM arrange_tag_batches WHERE id=?1`;
type BatchPick = RoundScope & { batchId: string; id: number; stockTagId: number; ownerCode: string; dueLineId: number;
  pickedQty: number; dispatchedQty: number; status: string; doNo: string; seq: number };
const pickSelect = `SELECT p.arrange_batch_id AS batchId,p.id,p.stock_tag_id AS stockTagId,p.picked_by_code AS ownerCode,
  p.due_line_id AS dueLineId,p.picked_qty AS pickedQty,p.dispatched_qty AS dispatchedQty,p.status,
  d.delivery_date AS deliveryDate,d.delivery_time AS deliveryTime,d.fact,d.do_no AS doNo,d.seq
  FROM stock_picks p JOIN delivery_due_lines d ON d.id=p.due_line_id`;
const openRoundIds = `SELECT DISTINCT s.arrange_batch_id FROM stock_picks s JOIN delivery_due_lines d ON d.id=s.due_line_id
  WHERE s.picked_by_code=?1 AND d.delivery_date=?2 AND d.delivery_time=?3 AND d.fact=?4
    AND s.arrange_batch_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM arrange_tag_batches b WHERE b.id=s.arrange_batch_id)`;
const roundArgs = (user: CloudUser, scope: RoundScope) => [user.employeeCode, scope.deliveryDate, scope.deliveryTime, scope.fact];
function roundScope(raw: Partial<RoundScope>): RoundScope | null {
  const { deliveryDate, deliveryTime, fact } = raw;
  return typeof deliveryDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)
    && typeof deliveryTime === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(deliveryTime)
    && typeof fact === "string" && fact.trim().length > 0 && fact.length <= 160
    ? { deliveryDate, deliveryTime, fact } : null;
}
const inRound = (p: RoundScope, scope: RoundScope) =>
  p.deliveryDate === scope.deliveryDate && p.deliveryTime === scope.deliveryTime && p.fact === scope.fact;

function prepareBatchIssue(db: D1Database, id: string, picks: BatchPick[], source: Source, issuedAt: string, scope?: RoundScope) {
  const first = picks[0];
  const snapshot = { tag: source, pick: null, availableQty: source.availableQty, waitingQty: 0,
    latestPickId: source.latestPickId, canPrintRemaining: true, loadedAt: issuedAt };
  const labels: SplitTagLabel[] = picks.flatMap((pick) => createSplitLabels({ ...snapshot, pick, waitingQty: pick.pickedQty }, ["delivery"])
    .map((label) => ({ ...label, seq: pick.seq })));
  if (source.availableQty > 0) labels.push(...createSplitLabels(snapshot, ["remaining"]));
  const statement = db.prepare(`INSERT OR IGNORE INTO arrange_tag_batches (id,stock_tag_id,last_pick_id,owner_code,labels_json,issued_at)
    SELECT ?1,tag.id,?3,?4,?5,?6 FROM stock_tags tag WHERE tag.id=?2 AND tag.status='in_stock'
      AND ${AVAILABLE_STOCK_SQL}=?7 AND (SELECT max(p.id) FROM stock_picks p WHERE p.stock_tag_id=tag.id)=?3
      AND (SELECT count(*) FROM stock_picks p WHERE p.arrange_batch_id=?1 AND p.status='staged' AND p.dispatched_qty=0)=?8
      ${scope ? `AND (SELECT count(*) FROM stock_picks p JOIN delivery_due_lines d ON d.id=p.due_line_id
        WHERE p.arrange_batch_id=?1 AND p.picked_by_code=?4
          AND d.delivery_date=?9 AND d.delivery_time=?10 AND d.fact=?11)=?8` : ""}
  `).bind(id, first.stockTagId, source.latestPickId, first.ownerCode, JSON.stringify(labels), issuedAt, source.availableQty, picks.length,
    ...(scope ? [scope.deliveryDate, scope.deliveryTime, scope.fact] : []));
  return { statement, result: { id, issuedAt, labels, omitted: 0 } };
}

const validPicks = (picks: BatchPick[]) => picks.length <= MAX_ARRANGE_BATCH_PICKS && picks.every((p) =>
  p.status === "staged" && !p.dispatchedQty && p.stockTagId === picks[0].stockTagId && p.ownerCode === picks[0].ownerCode);

async function issueRound(db: D1Database, user: CloudUser, scope: RoundScope) {
  const args = roundArgs(user, scope);
  const picks = (await db.prepare(`${pickSelect} WHERE p.arrange_batch_id IN (${openRoundIds}) ORDER BY p.id`)
    .bind(...args).all<BatchPick>()).results;
  if (!picks.length) return json({ batches: [], blocked: 0 });
  const sources = (await db.prepare(`${stockSelect} WHERE tag.id IN (
    SELECT stock_tag_id FROM stock_picks WHERE arrange_batch_id IN (${openRoundIds})
  )`).bind(...args).all<Source>()).results;
  const bySource = new Map(sources.map((s) => [s.id, s]));
  const groups = new Map<string, BatchPick[]>();
  for (const pick of picks) {
    let group = groups.get(pick.batchId);
    if (!group) { group = []; groups.set(pick.batchId, group); }
    group.push(pick);
  }
  const issuedAt = new Date().toISOString();
  const operations = [];
  for (const [id, group] of groups) {
    const source = bySource.get(group[0].stockTagId);
    if (source?.status !== "in_stock" || !validPicks(group) || group.some((p) => !inRound(p, scope) || p.ownerCode !== user.employeeCode)) continue;
    operations.push(prepareBatchIssue(db, id, group, source, issuedAt, scope));
  }
  const written = operations.length ? await db.batch(operations.map((op) => op.statement)) : [];
  const batches = operations.flatMap((op, i) => written[i].meta.changes ? [op.result] : []);
  return json({ batches, blocked: groups.size - batches.length });
}

async function readSaved(db: D1Database, id: string, user: CloudUser) {
  const record = await db.prepare(issuedSql).bind(id).first<Saved>();
  if (!record) return null;
  if (!readableOwner(user, record.ownerCode)) return json({ error: "ไม่มีสิทธิ์พิมพ์ชุดนี้" }, 403);
  const labels = JSON.parse(record.labelsJson) as SplitTagLabel[];
  const source = await db.prepare(stockSql).bind(record.stockTagId).first<Source>();
  const printable = await db.prepare(`SELECT id FROM stock_picks WHERE arrange_batch_id=?1 AND status='staged' AND dispatched_qty=0`)
    .bind(id).all<{ id: number }>();
  const active = new Set(printable.results.map((pick) => pick.id));
  const available = labels.filter((label) => label.kind === "delivery" ? active.has(label.pickId!)
    : source?.status === "in_stock" && source.latestPickId === record.lastPickId && source.availableQty === label.qty);
  return json({ id, issuedAt: record.issuedAt, labels: available, omitted: labels.length - available.length });
}

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user || !canRead(user)) return json({ error: "ไม่มีสิทธิ์ดูชุด Tag" }, user ? 403 : 401);
    const { DB } = getRuntimeEnv();
    if (!DB) throw new Error("D1 unavailable");
    const params = new URL(request.url).searchParams;
    const id = params.get("id");
    if (id) {
      if (!validArrangeBatchId(id)) return json({ error: "รหัสชุดไม่ถูกต้อง" }, 400);
      if (params.has("deliveryDate")) {
        const scope = roundScope(Object.fromEntries(params));
        if (!scope) return json({ error: "กรุณาเลือกวันที่ รอบส่ง และ FAC ให้ครบ" }, 400);
        const picks = (await DB.prepare(`${pickSelect} WHERE p.arrange_batch_id=?1`).bind(id).all<BatchPick>()).results;
        if (!picks.length || picks.some((pick) => !inRound(pick, scope) || pick.ownerCode !== user.employeeCode)) {
          return json({ error: "ชุด Tag ไม่อยู่ในรอบส่งที่เลือก" }, 409);
        }
      }
      return await readSaved(DB, id, user) || json({ error: "ยังไม่พบชุดที่ปิดแล้ว" }, 404);
    }
    if (params.has("deliveryDate")) {
      const scope = roundScope(Object.fromEntries(params));
      if (!scope) return json({ error: "กรุณาเลือกวันที่ รอบส่ง และ FAC ให้ครบ" }, 400);
      const args = roundArgs(user, scope);
      const open = await DB.prepare(`
        SELECT p.arrange_batch_id AS id,tag.tag_id AS stockTagCode,tag.material_code AS materialCode,
          count(*) AS boxes,sum(p.picked_qty) AS quantity, ${AVAILABLE_STOCK_SQL} AS availableQty,
          MIN(d.delivery_date=?2 AND d.delivery_time=?3 AND d.fact=?4 AND p.picked_by_code=?1) AS wholeRound
        FROM stock_picks p JOIN stock_tags tag ON tag.id=p.stock_tag_id
        JOIN delivery_due_lines d ON d.id=p.due_line_id
        WHERE p.arrange_batch_id IN (${openRoundIds})
        GROUP BY p.arrange_batch_id,tag.id ORDER BY MIN(p.id)
      `).bind(...args).all();
      const issued = await DB.prepare(`
        SELECT b.id,b.issued_at AS issuedAt, json_extract(b.labels_json,'$[0].sourceTagId') AS stockTagCode
        FROM arrange_tag_batches b WHERE b.owner_code=?1
          AND EXISTS (SELECT 1 FROM stock_picks p WHERE p.arrange_batch_id=b.id)
          AND NOT EXISTS (
            SELECT 1 FROM stock_picks p JOIN delivery_due_lines d ON d.id=p.due_line_id
            WHERE p.arrange_batch_id=b.id AND (d.delivery_date<>?2 OR d.delivery_time<>?3 OR d.fact<>?4)
          ) ORDER BY issued_at DESC,b.id LIMIT 100
      `).bind(...args).all();
      return json({ open: open.results, issued: issued.results });
    }
    const open = await DB.prepare(`
      SELECT p.arrange_batch_id AS id,tag.tag_id AS stockTagCode,tag.material_code AS materialCode,
        count(*) AS boxes,sum(p.picked_qty) AS quantity, ${AVAILABLE_STOCK_SQL} AS availableQty
      FROM stock_picks p JOIN stock_tags tag ON tag.id=p.stock_tag_id
      WHERE p.picked_by_code=?1 AND p.arrange_batch_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM arrange_tag_batches b WHERE b.id=p.arrange_batch_id)
      GROUP BY p.arrange_batch_id,tag.id ORDER BY max(p.id) DESC LIMIT 30
    `).bind(user.employeeCode).all();
    const issued = await DB.prepare(`
      SELECT b.id,b.issued_at AS issuedAt, json_extract(b.labels_json,'$[0].sourceTagId') AS stockTagCode
      FROM arrange_tag_batches b WHERE b.owner_code=?1 ORDER BY issued_at DESC LIMIT 20
    `).bind(user.employeeCode).all();
    return json({ open: open.results, issued: issued.results });
  } catch (error) {
    console.error("Arrange batch GET failed", error);
    return json({ error: "โหลดชุดแบ่งงานไม่สำเร็จ" }, 500);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user || !canRead(user) || !hasPermission(user, "arrange-edit")) return json({ error: "ไม่มีสิทธิ์จบการแบ่ง" }, user ? 403 : 401);
    const body = await request.json() as Partial<RoundScope> & { id?: string; mode?: string };
    const { DB } = getRuntimeEnv();
    if (!DB) throw new Error("D1 unavailable");
    if (body.mode === "round") {
      const scope = roundScope(body);
      return scope ? await issueRound(DB, user, scope) : json({ error: "กรุณาเลือกวันที่ รอบส่ง และ FAC ให้ครบ" }, 400);
    }
    const { id } = body;
    if (typeof id !== "string" || !validArrangeBatchId(id)) return json({ error: "รหัสชุดไม่ถูกต้อง" }, 400);
    const existing = await readSaved(DB, id, user);
    if (existing) return existing;
    const picks = (await DB.prepare(`${pickSelect} WHERE p.arrange_batch_id=?1 ORDER BY p.id`).bind(id).all<BatchPick>()).results;
    const first = picks[0];
    if (!first) return json({ error: "ไม่พบงานจัดในชุดนี้" }, 404);
    if (!readableOwner(user, first.ownerCode)) return json({ error: "ไม่มีสิทธิ์ปิดชุดนี้" }, 403);
    if (!validPicks(picks)) {
      return json({ error: "รายการจัดงานเปลี่ยนแล้ว กรุณาตรวจสอบชุดก่อนพิมพ์" }, 409);
    }
    const source = await DB.prepare(stockSql).bind(first.stockTagId).first<Source>();
    if (!source || source.status !== "in_stock") return json({ error: "ไม่พบ Stock ต้นทางที่พร้อมใช้" }, 409);
    const issuedAt = new Date().toISOString();
    await prepareBatchIssue(DB, id, picks, source, issuedAt).statement.run();
    return await readSaved(DB, id, user) || json({ error: "ยอดเปลี่ยนระหว่างปิดชุด กรุณาโหลดใหม่แล้วลองอีกครั้ง" }, 409);
  } catch (error) {
    console.error("Arrange batch POST failed", error);
    return json({ error: "ปิดชุดแบ่งงานไม่สำเร็จ" }, 500);
  }
}
