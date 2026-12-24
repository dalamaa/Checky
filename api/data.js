import { createClient } from "@libsql/client";

export default async function handler(req, res) {
  try {
    const { action, password, data, version } = req.body || {};
    if (
      req.method !== "POST" ||
      !process.env.APP_PASSWORD ||
      password !== process.env.APP_PASSWORD
    )
      return res.status(401).json({ error: "Wrong password." });
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN)
      return res.status(500).json({ error: "Turso is not set up in Vercel." });

    const db = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
    await db.execute(
      "CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL)",
    );

    if (action === "load") {
      const row = (
        await db.execute("SELECT data, version FROM ledger WHERE id = 1")
      ).rows[0];
      return res.json({
        data: row ? JSON.parse(row.data) : null,
        version: row ? Number(row.version) : 0,
      });
    }

    if (action === "save") {
      if (!data?.lists?.[data.cur])
        return res.status(400).json({ error: "Nothing valid to save." });
      // One statement does the version check and the write together.
      const out = await db.execute(
        Number(version) === 0
          ? {
              sql: "INSERT INTO ledger (id, data, version) VALUES (1, ?, 1) ON CONFLICT(id) DO NOTHING",
              args: [JSON.stringify(data)],
            }
          : {
              sql: "UPDATE ledger SET data = ?, version = version + 1 WHERE id = 1 AND version = ?",
              args: [JSON.stringify(data), Number(version)],
            },
      );
      if (!out.rowsAffected)
        return res.status(409).json({
          error:
            "Another device saved since you opened this page. Reload to get its copy.",
        });
      return res.json({ version: Number(version) + 1 });
    }

    res.status(400).json({ error: "Unknown action." });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
