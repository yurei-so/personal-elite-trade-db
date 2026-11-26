import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { loadConfig } from "../config";
import { parseImportedPowerplaySystem } from "./importer";
import { createDatabaseManager, type DatabaseManager } from "./manager";

const formatVersion = 1;
const maxCompressedBytes = 16 * 1024 * 1024;

const schema = `
  CREATE SCHEMA IF NOT EXISTS eddb_archive;
  CREATE TABLE IF NOT EXISTS eddb_archive.powerplay_snapshots (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sha256 text NOT NULL,
    format_version integer NOT NULL,
    source text NOT NULL,
    snapshot_at timestamptz,
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    row_count integer NOT NULL CHECK (row_count > 0),
    UNIQUE (sha256, format_version)
  );
  CREATE TABLE IF NOT EXISTS eddb_archive.powerplay_rows (
    snapshot_id bigint NOT NULL REFERENCES eddb_archive.powerplay_snapshots(id),
    system_id bigint NOT NULL,
    power text NOT NULL,
    data jsonb NOT NULL,
    PRIMARY KEY (snapshot_id, system_id, power)
  );
`;

export async function importPowerplaySnapshot(
  database: DatabaseManager, filePath: string, source: string, snapshotAt: string | null,
): Promise<{ id: string; row_count: number; reused: boolean }> {
  const file = await open(filePath, "r");
  const compressed = await (async () => {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        bytes += chunk.length;
        if (bytes > maxCompressedBytes) throw new Error("PowerPlay archive exceeds the compressed input limit");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } finally {
      await file.close();
    }
  })();
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  const input: unknown = JSON.parse(gunzipSync(compressed, { maxOutputLength: 128 * 1024 * 1024 }).toString("utf8"));
  if (!Array.isArray(input) || !input.length) throw new Error("Expected a nonempty PowerPlay archive array");

  const rows = input.map((record, index) => {
    const row = parseImportedPowerplaySystem(JSON.stringify(record));
    if (!row || !Number.isSafeInteger(row.systemId) || row.systemId < 1) {
      throw new Error(`Invalid PowerPlay row at index ${index}`);
    }
    return row;
  });

  return database.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(38370, 1)");
    await client.query(schema);
    const prior = await client.query<{ id: string; row_count: number; source: string; same_date: boolean }>(
      `SELECT id, row_count, source, snapshot_at IS NOT DISTINCT FROM $3::timestamptz AS same_date
       FROM eddb_archive.powerplay_snapshots WHERE sha256 = $1 AND format_version = $2`,
      [sha256, formatVersion, snapshotAt],
    );
    if (prior.rows[0]) {
      const { id, row_count, source: priorSource, same_date } = prior.rows[0];
      if (source !== priorSource || !same_date) throw new Error("Archive already registered with different provenance");
      return { id, row_count, reused: true };
    }
    const inserted = await client.query<{ id: string; row_count: number }>(
      `INSERT INTO eddb_archive.powerplay_snapshots (sha256, format_version, source, snapshot_at, row_count)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, row_count`,
      [sha256, formatVersion, source, snapshotAt, rows.length],
    );
    const entry = inserted.rows[0]!;
    for (let start = 0; start < rows.length; start += 2000) {
      await client.query(
        `INSERT INTO eddb_archive.powerplay_rows (snapshot_id, system_id, power, data)
         SELECT $1, (item->>'systemId')::bigint, item->>'power', item
         FROM jsonb_array_elements($2::jsonb) AS item`,
        [entry.id, JSON.stringify(rows.slice(start, start + 2000))],
      );
    }
    await client.query("UPDATE eddb_archive.powerplay_snapshots SET available_at = clock_timestamp() WHERE id = $1", [entry.id]);
    return { ...entry, reused: false };
  });
}

async function main(args: string[]): Promise<void> {
  const [command, first, second, third, ...extra] = args;
  const validDate = third === undefined || (/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(third) && Number.isFinite(Date.parse(third)));
  const validImport = command === "import" && first && second?.trim() && validDate && extra.length === 0;
  const validList = command === "list" && args.length === 1;
  const validDiff = command === "diff" && args.length === 3 && [first, second].every((id) => id && /^[1-9]\d{0,17}$/.test(id));
  if (!validImport && !validList && !validDiff) {
    throw new Error("Usage: powerplay-snapshots import FILE SOURCE [ISO_SNAPSHOT_TIME] | list | diff OLD_ID NEW_ID");
  }
  const database = createDatabaseManager(loadConfig());
  try {
    if (validImport) {
      console.log(JSON.stringify(await importPowerplaySnapshot(database, first!, second!, third ?? null)));
    } else if (validList) {
      const result = await database.query("SELECT * FROM eddb_archive.powerplay_snapshots ORDER BY available_at DESC, id DESC LIMIT 100");
      console.log(JSON.stringify(result.rows, null, 2));
    } else {
      const known = await database.query("SELECT id FROM eddb_archive.powerplay_snapshots WHERE id IN ($1, $2)", [first!, second!]);
      if (known.rowCount !== new Set([first, second]).size) throw new Error("Unknown PowerPlay snapshot ID");
      const result = await database.query(
        `WITH old AS (SELECT * FROM eddb_archive.powerplay_rows WHERE snapshot_id=$1),
              new AS (SELECT * FROM eddb_archive.powerplay_rows WHERE snapshot_id=$2)
         SELECT coalesce(old.system_id,new.system_id) AS system_id, coalesce(old.power,new.power) AS power,
           CASE WHEN old.snapshot_id IS NULL THEN 'only_in_new'
                WHEN new.snapshot_id IS NULL THEN 'only_in_old' ELSE 'changed' END AS comparison,
           old.data AS old, new.data AS new
         FROM old FULL JOIN new USING (system_id,power)
         WHERE old.data - 'updatedAt' IS DISTINCT FROM new.data - 'updatedAt'
         ORDER BY 1,2 LIMIT 101`, [first!, second!],
      );
      console.log(JSON.stringify({ rows: result.rows.slice(0, 100), truncated: result.rows.length > 100 }, null, 2));
    }
  } finally {
    await database.close();
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
