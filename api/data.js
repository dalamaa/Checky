import { createClient } from "@libsql/client";

// One row per entry. The old "ledger" table is left alone and never read.
const MAKE_TABLE = `CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  hackathon TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  counted INTEGER NOT NULL DEFAULT 0,
  marked INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT 'Not ready'
)`;

const clean = (v, max) =>
  typeof v === "string" ? v.trim().slice(0, max || 400) : "";
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};
const versionOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : 0;
};
const counts = (c) => {
  const src = isObject(c) ? c : {};
  const num = (x) => {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const verdicts = ["Rejected", "Ready", "Not ready"];
  return {
    passed: num(src.passed),
    failed: num(src.failed),
    counted: num(src.counted),
    marked: num(src.marked),
    verdict: verdicts.includes(src.verdict) ? src.verdict : "Not ready",
  };
};

export default async function handler(req, res) {
  try {
    if (req.method !== "POST")
      return res.status(405).json({ error: "Use POST for this." });
    const body = req.body || {};
    if (!process.env.APP_PASSWORD || body.password !== process.env.APP_PASSWORD)
      return res.status(401).json({ error: "Wrong password." });
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN)
      return res.status(500).json({ error: "Turso is not set up in Vercel." });

    const db = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
    await db.execute(MAKE_TABLE);

    const action = body.action;
    const now = new Date().toISOString();
    if (action === "list") {
      const out = await db.execute(
        "SELECT id, name, hackathon, version, updated_at, passed, failed, counted, marked, verdict FROM entries ORDER BY updated_at DESC, id DESC",
      );
      return res.json({
        entries: out.rows.map((r) => ({
          id: Number(r.id),
          name: r.name,
          hackathon: r.hackathon,
          version: Number(r.version),
          updatedAt: r.updated_at,
          passed: Number(r.passed),
          failed: Number(r.failed),
          counted: Number(r.counted),
          marked: Number(r.marked),
          verdict: r.verdict,
        })),
      });
    }

    if (action === "open") {
      const id = idOf(body.id);
      if (!id)
        return res.status(400).json({ error: "That entry number is not valid." });
      const row = (
        await db.execute({
          sql: "SELECT id, name, hackathon, content, version, updated_at FROM entries WHERE id = ?",
          args: [id],
        })
      ).rows[0];
      if (!row)
        return res
          .status(404)
          .json({ error: "That entry no longer exists. Reload the list." });
      return res.json({
        entry: {
          id: Number(row.id),
          name: row.name,
          hackathon: row.hackathon,
          content: JSON.parse(row.content),
          version: Number(row.version),
          updatedAt: row.updated_at,
        },
      });
    }

    if (action === "create") {
      const name = clean(body.name);
      if (!name)
        return res.status(400).json({ error: "Give the entry a name first." });
      if (!isObject(body.content))
        return res.status(400).json({ error: "Nothing valid to save." });
      const c = counts(body.counts);
      const out = await db.execute({
        sql: "INSERT INTO entries (name, hackathon, content, version, updated_at, passed, failed, counted, marked, verdict) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
        args: [
          name,
          clean(body.hackathon),
          JSON.stringify(body.content),
          now,
          c.passed,
          c.failed,
          c.counted,
          c.marked,
          c.verdict,
        ],
      });
      return res.json({
        entry: { id: Number(out.lastInsertRowid), version: 1, updatedAt: now },
      });
    }
    const id = idOf(body.id);
    const version = versionOf(body.version);
    if (!id)
      return res.status(400).json({ error: "That entry number is not valid." });

    // Why a versioned write changed nothing: the row is gone, or its version moved on.
    const conflict = async () => {
      const row = (
        await db.execute({ sql: "SELECT id FROM entries WHERE id = ?", args: [id] })
      ).rows[0];
      if (!row)
        return res
          .status(404)
          .json({ error: "That entry was deleted on another device. Reload the list." });
      return res.status(409).json({
        error:
          "Another device saved this entry since you loaded it. Reload to get its copy before saving again.",
      });
    };

    if (action === "save") {
      const name = clean(body.name);
      if (!name)
        return res.status(400).json({ error: "The entry name cannot be empty." });
      if (!version || !isObject(body.content))
        return res.status(400).json({ error: "Nothing valid to save." });
      const c = counts(body.counts);
      const text = JSON.stringify(body.content);
      if (text.length > 900000)
        return res.status(413).json({ error: "This entry is too big to save." });
      // One statement checks the version and writes, so two devices cannot overwrite each other.
      const out = await db.execute({
        sql: "UPDATE entries SET name = ?, hackathon = ?, content = ?, version = version + 1, updated_at = ?, passed = ?, failed = ?, counted = ?, marked = ?, verdict = ? WHERE id = ? AND version = ?",
        args: [
          name,
          clean(body.hackathon),
          text,
          now,
          c.passed,
          c.failed,
          c.counted,
          c.marked,
          c.verdict,
          id,
          version,
        ],
      });
      if (!out.rowsAffected) return conflict();
      return res.json({ version: version + 1, updatedAt: now });
    }

    if (action === "rename") {
      const name = clean(body.name);
      if (!name)
        return res.status(400).json({ error: "Give the entry a name first." });
      if (!version)
        return res.status(400).json({ error: "Nothing valid to save." });
      const out = await db.execute({
        sql: "UPDATE entries SET name = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?",
        args: [name, now, id, version],
      });
      if (!out.rowsAffected) return conflict();
      return res.json({ version: version + 1, updatedAt: now });
    }

    if (action === "delete") {
      if (!version)
        return res.status(400).json({ error: "Nothing valid to delete." });
      const out = await db.execute({
        sql: "DELETE FROM entries WHERE id = ? AND version = ?",
        args: [id, version],
      });
      if (!out.rowsAffected) return conflict();
      return res.json({ deleted: true });
    }

    res.status(400).json({ error: "Unknown action." });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
