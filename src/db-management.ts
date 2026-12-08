// Database Management routes for the hurricane-penetrations Worker.
//
// Install:
//   1. Copy this file next to src/index.ts in the Worker project.
//   2. In src/index.ts add:   import { handleDbManagement } from "./db-management";
//   3. In the fetch handler, right AFTER the X-Admin-Token check and BEFORE the
//      existing route list, add:
//
//        const dbm = await handleDbManagement(request, env, parts);
//        if (dbm) return dbm;
//
//   4. wrangler deploy
//
// Every route here lives under /admin, so the existing token check already
// guards them. No CORS change is needed: reads are GET, writes are POST.
//
// Routes:
//   GET  /admin/people/:id/detail    person + every crew entry + legacy/all-time totals
//   GET  /admin/storms/:id/detail    storm + its flights (with crew counts)
//   GET  /admin/missions/:id/detail  flight + its storm + everyone on board
//   GET  /admin/missions/all         every flight with its storm name (for search)
//   POST /admin/batch                apply a list of changes in ONE transaction

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token"
};

function respond(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS }
  });
}

// The "Legacy/Unknown" storm holds historical counts that predate per-flight
// records. It is found by name so no id is hardcoded.
const LEGACY_STORM_NAME = "Legacy/Unknown";

type FieldKind = "text" | "text_req" | "int_req" | "bool" | "date" | "ref";
const SCHEMA: Record<string, Record<string, FieldKind>> = {
  people: { first_name: "text_req", last_name: "text_req", affiliation: "text", active: "bool" },
  storms: { name: "text_req", season_year: "int_req" },
  missions: { storm_id: "ref", flight_designation: "text", mission_date: "date" },
  penetrations: { mission_id: "ref", person_id: "ref", penetration_count: "int_req" }
};

function coerce(table: string, field: string, value: unknown): unknown {
  const kind = SCHEMA[table]?.[field];
  if (!kind) throw new Error(`${table}.${field} cannot be edited`);
  switch (kind) {
    case "text": {
      if (value === null || value === undefined) return null;
      const s = String(value).trim();
      return s === "" ? null : s;
    }
    case "text_req": {
      const s = value === null || value === undefined ? "" : String(value).trim();
      if (!s) throw new Error(`${table}.${field} cannot be empty`);
      return s;
    }
    case "int_req":
    case "ref": {
      const n = Number(value);
      if (!Number.isInteger(n) || (kind === "ref" ? n <= 0 : n < 0)) {
        throw new Error(`${table}.${field} must be a ${kind === "ref" ? "valid id" : "whole number 0 or more"}`);
      }
      return n;
    }
    case "bool":
      return value ? 1 : 0;
    case "date": {
      if (value === null || value === undefined || value === "") return null;
      const s = String(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${table}.${field} must be YYYY-MM-DD`);
      return s;
    }
  }
}

function positiveId(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error("invalid id");
  return n;
}

interface Op {
  op: "update" | "insert" | "delete";
  table: string;
  id?: number;
  fields?: Record<string, unknown>;
}

export async function handleDbManagement(
  request: Request,
  env: { DB: D1Database },
  parts: string[]
): Promise<Response | null> {
  if (parts[0] !== "admin") return null;
  const db = env.DB;

  try {
    // ---- Reads ------------------------------------------------------------

    if (request.method === "GET" && parts[1] === "missions" && parts[2] === "all" && parts.length === 3) {
      const { results } = await db.prepare(
        `SELECT m.id, m.storm_id, m.flight_designation, m.mission_date,
                s.name AS storm_name, s.season_year,
                (SELECT COUNT(*) FROM penetrations p WHERE p.mission_id = m.id) AS crew_count
         FROM missions m JOIN storms s ON s.id = m.storm_id
         ORDER BY COALESCE(m.mission_date, '') DESC, s.season_year DESC, m.id DESC`
      ).all();
      return respond({ missions: results });
    }

    if (request.method === "GET" && parts[1] === "people" && parts[3] === "detail" && parts.length === 4) {
      const id = positiveId(parts[2]);
      const person = await db.prepare(
        "SELECT id, first_name, last_name, affiliation, active FROM people WHERE id = ?"
      ).bind(id).first();
      if (!person) return respond({ error: "person not found" }, 404);

      const { results: entries } = await db.prepare(
        `SELECT p.id AS penetration_id, p.penetration_count,
                m.id AS mission_id, m.flight_designation, m.mission_date,
                s.id AS storm_id, s.name AS storm_name, s.season_year,
                CASE WHEN s.name = ? THEN 1 ELSE 0 END AS is_legacy
         FROM penetrations p
         JOIN missions m ON m.id = p.mission_id
         JOIN storms s ON s.id = m.storm_id
         WHERE p.person_id = ?
         ORDER BY is_legacy DESC, s.season_year DESC, COALESCE(m.mission_date, '') DESC, m.id DESC`
      ).bind(LEGACY_STORM_NAME, id).all();

      const legacyMission = await db.prepare(
        `SELECT m.id FROM missions m JOIN storms s ON s.id = m.storm_id
         WHERE s.name = ? ORDER BY m.id LIMIT 1`
      ).bind(LEGACY_STORM_NAME).first<{ id: number }>();

      return respond({
        person,
        entries,
        legacy_mission_id: legacyMission ? legacyMission.id : null
      });
    }

    if (request.method === "GET" && parts[1] === "storms" && parts[3] === "detail" && parts.length === 4) {
      const id = positiveId(parts[2]);
      const storm = await db.prepare("SELECT id, name, season_year FROM storms WHERE id = ?").bind(id).first();
      if (!storm) return respond({ error: "storm not found" }, 404);
      const { results: missions } = await db.prepare(
        `SELECT m.id, m.storm_id, m.flight_designation, m.mission_date,
                COUNT(p.id) AS crew_count,
                COALESCE(SUM(p.penetration_count), 0) AS total_penetrations
         FROM missions m LEFT JOIN penetrations p ON p.mission_id = m.id
         WHERE m.storm_id = ?
         GROUP BY m.id
         ORDER BY COALESCE(m.mission_date, '') DESC, m.id DESC`
      ).bind(id).all();
      return respond({ storm, missions });
    }

    if (request.method === "GET" && parts[1] === "missions" && parts[3] === "detail" && parts.length === 4) {
      const id = positiveId(parts[2]);
      const mission = await db.prepare(
        `SELECT m.id, m.storm_id, m.flight_designation, m.mission_date,
                s.name AS storm_name, s.season_year
         FROM missions m JOIN storms s ON s.id = m.storm_id WHERE m.id = ?`
      ).bind(id).first();
      if (!mission) return respond({ error: "flight not found" }, 404);
      const { results: crew } = await db.prepare(
        `SELECT p.id AS penetration_id, p.penetration_count,
                pe.id AS person_id, pe.first_name, pe.last_name, pe.affiliation
         FROM penetrations p JOIN people pe ON pe.id = p.person_id
         WHERE p.mission_id = ?
         ORDER BY pe.last_name, pe.first_name`
      ).bind(id).all();
      return respond({ mission, crew });
    }

    // ---- Batch write ------------------------------------------------------
    // Body: { ops: Op[] }. Every op is validated first; then all statements
    // run in one D1 batch, which is a single transaction: if any statement
    // fails, nothing is written.

    if (request.method === "POST" && parts[1] === "batch" && parts.length === 2) {
      const body = (await request.json()) as { ops?: Op[] };
      const ops = Array.isArray(body.ops) ? body.ops : [];
      if (!ops.length) return respond({ error: "no changes submitted" }, 400);
      if (ops.length > 500) return respond({ error: "too many changes in one save (max 500)" }, 400);

      const stmts: D1PreparedStatement[] = [];
      const describe: string[] = [];

      ops.forEach((o, i) => {
        const where = `change #${i + 1}`;
        if (!o || !SCHEMA[o.table]) throw new Error(`${where}: unknown table`);

        if (o.op === "update") {
          const id = positiveId(o.id);
          const entries = Object.entries(o.fields || {});
          if (!entries.length) throw new Error(`${where}: no fields`);
          const sets: string[] = [];
          const binds: unknown[] = [];
          for (const [f, v] of entries) {
            sets.push(`${f} = ?`); // f is whitelisted by coerce()
            binds.push(coerce(o.table, f, v));
          }
          binds.push(id);
          stmts.push(db.prepare(`UPDATE ${o.table} SET ${sets.join(", ")} WHERE id = ?`).bind(...binds));
          describe.push(`update ${o.table} ${id}`);
        } else if (o.op === "insert") {
          const fields = o.fields || {};
          const cols = Object.keys(SCHEMA[o.table]);
          const used: string[] = [];
          const binds: unknown[] = [];
          for (const c of cols) {
            if (fields[c] === undefined) {
              const kind = SCHEMA[o.table][c];
              if (kind === "text_req" || kind === "int_req" || kind === "ref") {
                throw new Error(`${where}: ${o.table}.${c} is required`);
              }
              continue;
            }
            used.push(c);
            binds.push(coerce(o.table, c, fields[c]));
          }
          stmts.push(
            db.prepare(`INSERT INTO ${o.table} (${used.join(", ")}) VALUES (${used.map(() => "?").join(", ")})`)
              .bind(...binds)
          );
          describe.push(`insert ${o.table}`);
        } else if (o.op === "delete") {
          const id = positiveId(o.id);
          // A flight takes its crew entries with it. Storms and people must be
          // empty first; the foreign keys reject the delete otherwise.
          if (o.table === "missions") {
            stmts.push(db.prepare("DELETE FROM penetrations WHERE mission_id = ?").bind(id));
            describe.push(`delete crew of missions ${id}`);
          }
          stmts.push(db.prepare(`DELETE FROM ${o.table} WHERE id = ?`).bind(id));
          describe.push(`delete ${o.table} ${id}`);
        } else {
          throw new Error(`${where}: unknown op`);
        }
      });

      const results = await db.batch(stmts);
      const changed = results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
      return respond({ ok: true, statements: stmts.length, rows_changed: changed, log: describe });
    }
  } catch (err) {
    const msg = (err as Error).message || "request failed";
    const friendly = /FOREIGN KEY/i.test(msg)
      ? "A storm or person still has flights/entries attached. Remove those first. Nothing was saved."
      : msg;
    return respond({ error: friendly }, /invalid|required|cannot|must|unknown|no fields/.test(msg) ? 400 : 500);
  }

  return null;
}
