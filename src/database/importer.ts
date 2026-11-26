import { createReadStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";

import type { DatabaseManager } from "./manager";

const DEFAULT_IMPORT_WORKSPACE = "import";
const DEFAULT_SYSTEMS_IMPORT_FILE = "systemsPopulated.json.gz";
const DEFAULT_STATIONS_IMPORT_FILE = "stations.json.gz";
const DEFAULT_POWERPLAY_IMPORT_FILE = "powerPlay.json.gz";
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_STATIONS_BATCH_SIZE = 1_000;
const DEFAULT_PROGRESS_RECORDS = 10_000;

export interface SystemsImportOptions {
  readonly batchSize?: number;
  readonly filePath?: string;
  readonly logger?: Pick<Console, "log" | "warn">;
  readonly workspacePath?: string;
}

export interface SystemsImportResult {
  readonly batchesPatched: number;
  readonly filePath: string;
  readonly systemDuplicatesSkipped: number;
  readonly systemsImported: number;
  readonly systemsSkipped: number;
  readonly workspacePath: string;
}

export interface StationsImportOptions {
  readonly batchSize?: number;
  readonly filePath?: string;
  readonly logger?: Pick<Console, "log" | "warn">;
  readonly workspacePath?: string;
}

export interface StationsImportResult {
  readonly batchesPatched: number;
  readonly filePath: string;
  readonly stationDuplicatesSkipped: number;
  readonly stationsImported: number;
  readonly stationsSkipped: number;
  readonly stationsWithoutImportedSystems: number;
  readonly workspacePath: string;
}

export interface PowerplayImportOptions {
  readonly batchSize?: number;
  readonly filePath?: string;
  readonly logger?: Pick<Console, "log" | "warn">;
  readonly workspacePath?: string;
}

export interface PowerplayImportResult {
  readonly batchesPatched: number;
  readonly filePath: string;
  readonly powerplayImported: number;
  readonly powerplaySkipped: number;
  readonly powerplayWithoutImportedSystems: number;
  readonly powerplaySystemsAdded: number;
  readonly workspacePath: string;
}

interface ImportedSystem {
  readonly id: number;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly updatedAt: string;
}

interface RawImportedSystem {
  readonly coords?: unknown;
  readonly date?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
}

interface RawCoordinates {
  readonly x?: unknown;
  readonly y?: unknown;
  readonly z?: unknown;
}

interface ImportedStation {
  readonly controllingFactionId: number | null;
  readonly controllingFactionName: string | null;
  readonly controllingFactionUpdatedAt: string | null;
  readonly distanceToArrival: number | null;
  readonly hasMarket: boolean;
  readonly id: number;
  readonly isPlanetary: boolean | null;
  readonly maxLandingPadSize: string | null;
  readonly name: string;
  readonly systemId: number;
  readonly systemName: string | null;
  readonly type: string | null;
  readonly updatedAt: string;
}

interface RawImportedStation {
  readonly controllingFaction?: unknown;
  readonly distanceToArrival?: unknown;
  readonly haveMarket?: unknown;
  readonly id?: unknown;
  readonly isPlanetary?: unknown;
  readonly marketId?: unknown;
  readonly maxLandingPadSize?: unknown;
  readonly name?: unknown;
  readonly systemId?: unknown;
  readonly systemName?: unknown;
  readonly type?: unknown;
  readonly updateTime?: unknown;
}

interface RawControllingFaction {
  readonly id?: unknown;
  readonly name?: unknown;
}

interface RawStationUpdateTime {
  readonly information?: unknown;
  readonly market?: unknown;
  readonly outfitting?: unknown;
  readonly shipyard?: unknown;
}

interface ImportedPowerplaySystem {
  readonly allegiance: string | null;
  readonly government: string | null;
  readonly power: string;
  readonly powerState: string;
  readonly state: string | null;
  readonly systemId: number;
  readonly systemName: string;
  readonly updatedAt: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface RawImportedPowerplaySystem {
  readonly allegiance?: unknown;
  readonly date?: unknown;
  readonly government?: unknown;
  readonly id?: unknown;
  readonly power?: unknown;
  readonly powerState?: unknown;
  readonly name?: unknown;
  readonly coords?: unknown;
  readonly state?: unknown;
}

interface RawCoordinates {
  readonly x?: unknown;
  readonly y?: unknown;
  readonly z?: unknown;
}

interface SystemIdRow {
  readonly id: string;
  readonly name: string;
}

interface ImportedSystemLookup {
  readonly ids: Set<number>;
  readonly names: Map<string, number>;
}

interface ImportPatchResult {
  readonly duplicatesSkipped: number;
  readonly imported: number;
}

export async function importSystems(
  database: DatabaseManager,
  options: SystemsImportOptions = {},
): Promise<SystemsImportResult> {
  const logger = options.logger ?? console;
  const workspacePath = path.resolve(options.workspacePath ?? DEFAULT_IMPORT_WORKSPACE);
  const filePath = path.resolve(
    options.filePath ?? path.join(workspacePath, DEFAULT_SYSTEMS_IMPORT_FILE),
  );
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const batch: ImportedSystem[] = [];
  const startedAt = Date.now();
  let batchesPatched = 0;
  let systemsParsed = 0;
  let systemDuplicatesSkipped = 0;
  let systemsImported = 0;
  let systemsSkipped = 0;

  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Import batch size must be a positive integer.");
  }

  await mkdir(workspacePath, { recursive: true });
  logger.log(`Import workspace ready at ${workspacePath}`);
  logger.log(`Importing systems from ${filePath}`);

  for await (const candidate of streamTopLevelJsonObjects(filePath)) {
    const system = parseImportedSystem(candidate);

    if (!system) {
      systemsSkipped += 1;
      continue;
    }

    systemsParsed += 1;
    batch.push(system);

    if (batch.length >= batchSize) {
      const result = await patchSystems(database, batch, logger);
      batchesPatched += 1;
      systemDuplicatesSkipped += result.duplicatesSkipped;
      systemsImported += result.imported;
      batch.length = 0;
    }

    if (shouldLogImportProgress(systemsParsed)) {
      logSystemImportProgress(logger, {
        batchesPatched,
        startedAt,
        systemDuplicatesSkipped,
        systemsImported,
        systemsParsed,
        systemsSkipped,
      });
    }
  }

  if (batch.length > 0) {
    const result = await patchSystems(database, batch, logger);
    batchesPatched += 1;
    systemDuplicatesSkipped += result.duplicatesSkipped;
    systemsImported += result.imported;
  }

  return {
    batchesPatched,
    filePath,
    systemDuplicatesSkipped,
    systemsImported,
    systemsSkipped,
    workspacePath,
  };
}

export async function importStations(
  database: DatabaseManager,
  options: StationsImportOptions = {},
): Promise<StationsImportResult> {
  const logger = options.logger ?? console;
  const workspacePath = path.resolve(options.workspacePath ?? DEFAULT_IMPORT_WORKSPACE);
  const filePath = path.resolve(
    options.filePath ?? path.join(workspacePath, DEFAULT_STATIONS_IMPORT_FILE),
  );
  const batchSize = options.batchSize ?? DEFAULT_STATIONS_BATCH_SIZE;
  const batch: ImportedStation[] = [];
  const startedAt = Date.now();
  let batchesPatched = 0;
  let stationDuplicatesSkipped = 0;
  let stationsImported = 0;
  let stationsParsed = 0;
  let stationsSkipped = 0;
  let stationsWithoutImportedSystems = 0;

  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Import batch size must be a positive integer.");
  }

  await mkdir(workspacePath, { recursive: true });
  logger.log(`Import workspace ready at ${workspacePath}`);
  logger.log(`Importing stations from ${filePath}`);

  const importedSystems = await loadImportedSystemLookup(database);
  logger.log(
    `Loaded ${importedSystems.ids.size.toLocaleString()} imported systems for station matching.`,
  );

  for await (const candidate of streamTopLevelJsonObjects(filePath)) {
    const station = parseImportedStation(candidate);

    if (!station) {
      stationsSkipped += 1;
      continue;
    }

    stationsParsed += 1;

    const resolvedSystemId = resolveImportedStationSystemId(station, importedSystems);

    if (resolvedSystemId === undefined) {
      stationsWithoutImportedSystems += 1;
    } else {
      batch.push({ ...station, systemId: resolvedSystemId });
    }

    if (batch.length >= batchSize) {
      const result = await patchStations(database, batch, logger);
      stationDuplicatesSkipped += result.duplicatesSkipped;
      stationsImported += result.imported;
      batchesPatched += 1;
      batch.length = 0;
    }

    if (shouldLogStationImportProgress(stationsParsed)) {
      if (batch.length > 0) {
        const result = await patchStations(database, batch, logger);
        stationDuplicatesSkipped += result.duplicatesSkipped;
        stationsImported += result.imported;
        batchesPatched += 1;
        batch.length = 0;
      }

      logStationImportProgress(logger, {
        batchesPatched,
        stationDuplicatesSkipped,
        startedAt,
        stationsImported,
        stationsParsed,
        stationsSkipped,
        stationsWithoutImportedSystems,
      });
    }
  }

  if (batch.length > 0) {
    const result = await patchStations(database, batch, logger);
    stationDuplicatesSkipped += result.duplicatesSkipped;
    stationsImported += result.imported;
    batchesPatched += 1;
  }

  return {
    batchesPatched,
    filePath,
    stationDuplicatesSkipped,
    stationsImported,
    stationsSkipped,
    stationsWithoutImportedSystems,
    workspacePath,
  };
}

export async function importPowerplay(
  database: DatabaseManager,
  options: PowerplayImportOptions = {},
): Promise<PowerplayImportResult> {
  const logger = options.logger ?? console;
  const workspacePath = path.resolve(options.workspacePath ?? DEFAULT_IMPORT_WORKSPACE);
  const filePath = path.resolve(
    options.filePath ?? path.join(workspacePath, DEFAULT_POWERPLAY_IMPORT_FILE),
  );
  const batchSize = options.batchSize ?? DEFAULT_STATIONS_BATCH_SIZE;
  const batch: ImportedPowerplaySystem[] = [];
  const systemsToAdd = new Map<number, ImportedSystem>();
  const pendingSystemIdsByName = new Map<string, number>();
  const startedAt = Date.now();
  const observedAt = new Date().toISOString();
  let batchesPatched = 0;
  let powerplayImported = 0;
  let powerplaySkipped = 0;
  let powerplayWithoutImportedSystems = 0;
  let powerplaySystemsAdded = 0;

  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Import batch size must be a positive integer.");
  }

  await mkdir(workspacePath, { recursive: true });
  logger.log(`Import workspace ready at ${workspacePath}`);
  logger.log(`Importing PowerPlay systems from ${filePath}`);

  const importedSystems = await loadImportedSystemLookup(database);
  logger.log(
    `Loaded ${importedSystems.ids.size.toLocaleString()} imported systems for PowerPlay matching.`,
  );

  let recordsParsed = 0;
  for await (const candidate of streamTopLevelJsonObjects(filePath)) {
    const system = parseImportedPowerplaySystem(candidate);

    if (!system) {
      powerplaySkipped += 1;
      continue;
    }

    recordsParsed += 1;
    if (!importedSystems.ids.has(system.systemId)) {
      const existingNameId = importedSystems.names.get(system.systemName);
      const pendingNameId = pendingSystemIdsByName.get(system.systemName);
      if ((existingNameId !== undefined && existingNameId !== system.systemId)
        || (pendingNameId !== undefined && pendingNameId !== system.systemId)) {
        powerplayWithoutImportedSystems += 1;
        continue;
      }
      const pending = systemsToAdd.get(system.systemId);
      if (!pending || Date.parse(system.updatedAt) > Date.parse(pending.updatedAt)) {
        systemsToAdd.set(system.systemId, {
          id: system.systemId,
          name: system.systemName,
          x: system.x,
          y: system.y,
          z: system.z,
          updatedAt: system.updatedAt,
        });
        pendingSystemIdsByName.set(system.systemName, system.systemId);
      }
    }

    batch.push(system);
    if (batch.length >= batchSize) {
      const newSystems = [...systemsToAdd.values()];
      if (newSystems.length > 0) {
        await patchSystems(database, newSystems, logger);
        for (const row of newSystems) {
          importedSystems.ids.add(row.id);
          importedSystems.names.set(row.name, row.id);
        }
        powerplaySystemsAdded += newSystems.length;
        systemsToAdd.clear();
        pendingSystemIdsByName.clear();
      }
      powerplayImported += await patchPowerplayBatch(database, batch, observedAt);
      batchesPatched += 1;
      batch.length = 0;
    }

    if (shouldLogImportProgress(recordsParsed)) {
      logger.log(
        `PowerPlay import progress: parsed ${recordsParsed.toLocaleString()}, imported ${powerplayImported.toLocaleString()}, missing systems ${powerplayWithoutImportedSystems.toLocaleString()}, malformed ${powerplaySkipped.toLocaleString()}, batches ${batchesPatched.toLocaleString()}, ${recordsPerSecond(recordsParsed, startedAt).toLocaleString()} records/s`,
      );
    }
  }

  if (batch.length > 0) {
    const newSystems = [...systemsToAdd.values()];
    if (newSystems.length > 0) {
      await patchSystems(database, newSystems, logger);
      for (const row of newSystems) {
        importedSystems.ids.add(row.id);
        importedSystems.names.set(row.name, row.id);
      }
      powerplaySystemsAdded += newSystems.length;
    }
    powerplayImported += await patchPowerplayBatch(database, batch, observedAt);
    batchesPatched += 1;
  }

  return {
    batchesPatched,
    filePath,
    powerplayImported,
    powerplaySkipped,
    powerplayWithoutImportedSystems,
    powerplaySystemsAdded,
    workspacePath,
  };
}

async function* streamTopLevelJsonObjects(
  filePath: string,
): AsyncGenerator<string> {
  const stream = createReadStream(filePath)
    .pipe(createGunzip())
    .setEncoding("utf8");
  let buffer = "";
  let objectStartIndex: number | undefined;
  let depth = 0;
  let isInString = false;
  let isEscaped = false;
  let scanIndex = 0;

  for await (const chunk of stream) {
    buffer += chunk;

    let compactUntil = 0;

    for (; scanIndex < buffer.length; scanIndex += 1) {
      const index = scanIndex;
      const character = buffer[index];

      if (isInString) {
        if (isEscaped) {
          isEscaped = false;
        } else if (character === "\\") {
          isEscaped = true;
        } else if (character === "\"") {
          isInString = false;
        }

        continue;
      }

      if (character === "\"") {
        isInString = true;
        continue;
      }

      if (character === "{") {
        if (depth === 0) {
          objectStartIndex = index;
        }

        depth += 1;
        continue;
      }

      if (character !== "}") {
        continue;
      }

      depth -= 1;

      if (depth !== 0 || objectStartIndex === undefined) {
        continue;
      }

      yield buffer.slice(objectStartIndex, index + 1);
      compactUntil = index + 1;
      objectStartIndex = undefined;
    }

    if (compactUntil > 0) {
      buffer = buffer.slice(compactUntil);
      scanIndex -= compactUntil;

      if (objectStartIndex !== undefined) {
        objectStartIndex -= compactUntil;
      }
    } else if (objectStartIndex === undefined && depth === 0) {
      const keepFrom = Math.max(0, buffer.length - 1);
      buffer = buffer.slice(keepFrom);
      scanIndex -= keepFrom;
    }
  }

  if (depth !== 0 || isInString) {
    throw new Error("Import file ended before the current JSON object was complete.");
  }
}

function parseImportedSystem(candidate: string): ImportedSystem | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }

  if (!isPlainObject(parsed)) {
    return undefined;
  }

  const rawSystem = parsed as RawImportedSystem;
  const coords = rawSystem.coords;

  if (!isPlainObject(coords)) {
    return undefined;
  }

  const rawCoords = coords as RawCoordinates;
  const id = readNumber(rawSystem.id);
  const name = readString(rawSystem.name);
  const x = readNumber(rawCoords.x);
  const y = readNumber(rawCoords.y);
  const z = readNumber(rawCoords.z);
  const updatedAt = readDate(rawSystem.date);

  if (
    id === undefined ||
    !name ||
    x === undefined ||
    y === undefined ||
    z === undefined ||
    !updatedAt
  ) {
    return undefined;
  }

  return {
    id,
    name,
    x,
    y,
    z,
    updatedAt,
  };
}

function parseImportedStation(candidate: string): ImportedStation | undefined {
  const rawStation = readStationHeader(candidate);

  if (!rawStation) {
    return undefined;
  }

  const id = readNumber(rawStation.marketId) ?? readNumber(rawStation.id);
  const systemId = readNumber(rawStation.systemId);
  const systemName = readStringOrNull(rawStation.systemName);
  const name = readString(rawStation.name);
  const updatedAt = readStationUpdatedAt(rawStation.updateTime);
  const controllingFaction = isPlainObject(rawStation.controllingFaction)
    ? rawStation.controllingFaction as RawControllingFaction
    : undefined;
  const controllingFactionUpdatedAt = isPlainObject(rawStation.updateTime)
    ? readDate((rawStation.updateTime as RawStationUpdateTime).information)
    : undefined;

  if (id === undefined || systemId === undefined || !name || !updatedAt) {
    return undefined;
  }

  return {
    controllingFactionId: readNumberOrNull(controllingFaction?.id),
    controllingFactionName: readStringOrNull(controllingFaction?.name),
    controllingFactionUpdatedAt: controllingFaction ? controllingFactionUpdatedAt ?? null : null,
    distanceToArrival: readNumberOrNull(rawStation.distanceToArrival),
    hasMarket: readBoolean(rawStation.haveMarket) ?? false,
    id,
    isPlanetary: readBooleanOrNull(rawStation.isPlanetary),
    maxLandingPadSize: readStringOrNull(rawStation.maxLandingPadSize),
    name,
    systemId,
    systemName,
    type: readStringOrNull(rawStation.type),
    updatedAt,
  };
}

export function parseImportedPowerplaySystem(
  candidate: string,
): ImportedPowerplaySystem | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }

  if (!isPlainObject(parsed)) {
    return undefined;
  }

  const raw = parsed as RawImportedPowerplaySystem;
  const systemId = readNumber(raw.id);
  const power = readString(raw.power);
  const powerState = readString(raw.powerState);
  const systemName = readString(raw.name);
  const coords = isPlainObject(raw.coords) ? raw.coords as RawCoordinates : undefined;
  const x = readNumber(coords?.x);
  const y = readNumber(coords?.y);
  const z = readNumber(coords?.z);
  const updatedAt = readDate(raw.date);

  if (systemId === undefined || !power || !powerState || !systemName
    || x === undefined || y === undefined || z === undefined || !updatedAt) {
    return undefined;
  }

  return {
    allegiance: readStringOrNull(raw.allegiance),
    government: readStringOrNull(raw.government),
    power,
    powerState,
    state: readStringOrNull(raw.state),
    systemId,
    systemName,
    updatedAt,
    x,
    y,
    z,
  };
}

function readStationHeader(candidate: string): RawImportedStation | undefined {
  const commoditiesIndex = candidate.indexOf("\"commodities\"");
  const header =
    commoditiesIndex < 0 ? candidate : `${candidate.slice(0, commoditiesIndex).replace(/,\s*$/u, "")}}`;

  try {
    const parsed = JSON.parse(header);

    return isPlainObject(parsed) ? (parsed as RawImportedStation) : undefined;
  } catch {
    return undefined;
  }
}

function readStationUpdatedAt(value: unknown): string | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const updateTime = value as RawStationUpdateTime;
  const dates = [
    updateTime.information,
    updateTime.market,
    updateTime.shipyard,
    updateTime.outfitting,
  ].map(readDate).filter((date): date is string => date !== undefined);

  return dates.reduce<string | undefined>(
    (latest, date) => !latest || Date.parse(date) > Date.parse(latest) ? date : latest,
    undefined,
  );
}

async function patchSystems(
  database: DatabaseManager,
  systems: readonly ImportedSystem[],
  logger: Pick<Console, "log" | "warn">,
): Promise<ImportPatchResult> {
  try {
    await patchSystemsBatch(database, systems);

    return { duplicatesSkipped: 0, imported: systems.length };
  } catch (error) {
    if (!isRecoverableImportDuplicateError(error)) {
      throw error;
    }
  }

  let duplicatesSkipped = 0;
  let imported = 0;

  for (const system of systems) {
    try {
      await patchSystemsBatch(database, [system]);
      imported += 1;
    } catch (error) {
      if (!isRecoverableImportDuplicateError(error)) {
        throw error;
      }

      duplicatesSkipped += 1;
      logger.warn(
        `Skipped duplicate system ${system.id} (${system.name}): ${formatImportError(error)}`,
      );
    }
  }

  return { duplicatesSkipped, imported };
}

async function patchSystemsBatch(
  database: DatabaseManager,
  systems: readonly ImportedSystem[],
): Promise<void> {
  await database.query(
    `
      INSERT INTO systems (id, name, x, y, z, updated_at)
      SELECT *
      FROM unnest(
        $1::bigint[],
        $2::text[],
        $3::double precision[],
        $4::double precision[],
        $5::double precision[],
        $6::timestamp with time zone[]
      )
      ON CONFLICT (id) DO UPDATE
      SET
        name = EXCLUDED.name,
        x = EXCLUDED.x,
        y = EXCLUDED.y,
        z = EXCLUDED.z,
        updated_at = EXCLUDED.updated_at
      WHERE systems.updated_at <= EXCLUDED.updated_at
    `,
    [
      systems.map((system) => system.id),
      systems.map((system) => system.name),
      systems.map((system) => system.x),
      systems.map((system) => system.y),
      systems.map((system) => system.z),
      systems.map((system) => system.updatedAt),
    ],
  );
}

async function loadImportedSystemLookup(
  database: DatabaseManager,
): Promise<ImportedSystemLookup> {
  const result = await database.query<SystemIdRow>(
    "SELECT id::text AS id, name FROM systems",
  );
  const ids = new Set<number>();
  const names = new Map<string, number>();

  for (const row of result.rows) {
    const id = Number(row.id);

    if (!Number.isFinite(id)) {
      continue;
    }

    ids.add(id);
    names.set(row.name, id);
  }

  return { ids, names };
}

function resolveImportedStationSystemId(
  station: ImportedStation,
  importedSystems: ImportedSystemLookup,
): number | undefined {
  if (importedSystems.ids.has(station.systemId)) {
    return station.systemId;
  }

  if (!station.systemName) {
    return undefined;
  }

  return importedSystems.names.get(station.systemName);
}

async function patchStations(
  database: DatabaseManager,
  stations: readonly ImportedStation[],
  logger: Pick<Console, "log" | "warn">,
): Promise<ImportPatchResult> {
  try {
    return { duplicatesSkipped: 0, imported: await patchStationsBatch(database, stations) };
  } catch (error) {
    if (!isRecoverableImportDuplicateError(error)) {
      throw error;
    }
  }

  let duplicatesSkipped = 0;
  let imported = 0;

  for (const station of stations) {
    try {
      imported += await patchStationsBatch(database, [station]);
    } catch (error) {
      if (!isRecoverableImportDuplicateError(error)) {
        throw error;
      }

      duplicatesSkipped += 1;
      logger.warn(
        `Skipped duplicate station ${station.id} (${station.name}) in system ${station.systemId}: ${formatImportError(error)}`,
      );
    }
  }

  return { duplicatesSkipped, imported };
}

async function patchStationsBatch(
  database: DatabaseManager,
  stations: readonly ImportedStation[],
): Promise<number> {
  let imported = 0;
  await database.transaction(async (client) => {
    const result = await client.query(
    `
      WITH patch_rows AS (
        SELECT *
        FROM unnest(
          $1::bigint[],
          $2::bigint[],
          $3::text[],
          $4::text[],
          $5::double precision[],
          $6::text[],
          $7::boolean[],
          $8::boolean[],
          $9::bigint[],
          $10::text[],
          $11::timestamp with time zone[],
          $12::timestamp with time zone[]
        ) AS patch(
          id,
          system_id,
          name,
          type,
          distance_to_arrival,
          max_landing_pad_size,
          has_market,
          is_planetary,
          controlling_faction_id,
          controlling_faction_name,
          controlling_faction_updated_at,
          updated_at
        )
      )
      INSERT INTO stations (
        id,
        system_id,
        name,
        type,
        distance_to_arrival,
        max_landing_pad_size,
        has_market,
        is_planetary,
        controlling_faction_id,
        controlling_faction_name,
        controlling_faction_updated_at,
        updated_at
      )
      SELECT
        patch.id,
        patch.system_id,
        patch.name,
        patch.type,
        patch.distance_to_arrival,
        patch.max_landing_pad_size,
        patch.has_market,
        patch.is_planetary,
        patch.controlling_faction_id,
        patch.controlling_faction_name,
        patch.controlling_faction_updated_at,
        patch.updated_at
      FROM patch_rows patch
      JOIN systems
        ON systems.id = patch.system_id
      ON CONFLICT (id) DO UPDATE
      SET
        system_id = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.system_id ELSE stations.system_id END,
        name = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.name ELSE stations.name END,
        type = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.type ELSE stations.type END,
        distance_to_arrival = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.distance_to_arrival ELSE stations.distance_to_arrival END,
        max_landing_pad_size = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.max_landing_pad_size ELSE stations.max_landing_pad_size END,
        has_market = stations.has_market OR EXCLUDED.has_market,
        is_planetary = CASE WHEN stations.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.is_planetary ELSE stations.is_planetary END,
        controlling_faction_id = CASE
          WHEN EXCLUDED.controlling_faction_updated_at IS NOT NULL
            AND (stations.controlling_faction_updated_at IS NULL
              OR stations.controlling_faction_updated_at <= EXCLUDED.controlling_faction_updated_at)
          THEN EXCLUDED.controlling_faction_id ELSE stations.controlling_faction_id END,
        controlling_faction_name = CASE
          WHEN EXCLUDED.controlling_faction_updated_at IS NOT NULL
            AND (stations.controlling_faction_updated_at IS NULL
              OR stations.controlling_faction_updated_at <= EXCLUDED.controlling_faction_updated_at)
          THEN EXCLUDED.controlling_faction_name ELSE stations.controlling_faction_name END,
        controlling_faction_updated_at = CASE
          WHEN EXCLUDED.controlling_faction_updated_at IS NOT NULL
            AND (stations.controlling_faction_updated_at IS NULL
              OR stations.controlling_faction_updated_at <= EXCLUDED.controlling_faction_updated_at)
          THEN EXCLUDED.controlling_faction_updated_at ELSE stations.controlling_faction_updated_at END,
        updated_at = GREATEST(stations.updated_at, EXCLUDED.updated_at)
    `,
    [
      stations.map((station) => station.id),
      stations.map((station) => station.systemId),
      stations.map((station) => station.name),
      stations.map((station) => station.type),
      stations.map((station) => station.distanceToArrival),
      stations.map((station) => station.maxLandingPadSize),
      stations.map((station) => station.hasMarket),
      stations.map((station) => station.isPlanetary),
      stations.map((station) => station.controllingFactionId),
      stations.map((station) => station.controllingFactionName),
      stations.map((station) => station.controllingFactionUpdatedAt),
      stations.map((station) => station.updatedAt),
    ],
    );

    await client.query(
      `
        WITH patch_rows AS (
          SELECT *
          FROM unnest(
            $1::text[], $2::text[], $3::bigint[], $4::text[],
            $5::timestamp with time zone[]
          ) AS patch(system_name, station_name, faction_id, faction_name, source_updated_at)
        )
        INSERT INTO station_faction_observations (
          station_id, faction_id, faction_name, source_updated_at, observed_at, source
        )
        SELECT
          stations.id, patch.faction_id, patch.faction_name,
          patch.source_updated_at, now(), 'edsm-stations-snapshot'
        FROM patch_rows patch
        JOIN systems ON systems.name = patch.system_name
        JOIN stations ON stations.system_id = systems.id AND stations.name = patch.station_name
        WHERE patch.faction_name IS NOT NULL
          AND patch.source_updated_at IS NOT NULL
        ON CONFLICT (station_id, faction_name, source_updated_at) DO NOTHING
      `,
      [
        stations.map((station) => station.systemName),
        stations.map((station) => station.name),
        stations.map((station) => station.controllingFactionId),
        stations.map((station) => station.controllingFactionName),
        stations.map((station) => station.controllingFactionUpdatedAt),
      ],
    );
    imported = result.rowCount ?? 0;
  });

  return imported;
}

async function patchPowerplayBatch(
  database: DatabaseManager,
  systems: readonly ImportedPowerplaySystem[],
  observedAt: string,
): Promise<number> {
  let imported = 0;
  await database.transaction(async (client) => {
    await client.query(
      `
        WITH patch_rows AS (
          SELECT *
          FROM unnest(
            $1::bigint[],
            $2::text[],
            $3::text[],
            $4::text[],
            $5::text[],
            $6::text[],
            $7::timestamp with time zone[],
            $8::timestamp with time zone[]
          ) AS patch(system_id, power, power_state, allegiance, government, system_state, source_updated_at, observed_at)
        )
        INSERT INTO powerplay_state_history (
          system_id, power, power_state, allegiance, government,
          system_state, source_updated_at, observed_at, source
        )
        SELECT
          patch.system_id, patch.power, patch.power_state, patch.allegiance,
          patch.government, patch.system_state, patch.source_updated_at, patch.observed_at,
          'edsm-powerplay-import'
        FROM patch_rows patch
        LEFT JOIN powerplay_systems current
          ON current.system_id = patch.system_id AND current.power = patch.power
        WHERE current.system_id IS NULL
           OR (
             current.updated_at <= patch.source_updated_at
             AND (current.power_state, current.allegiance, current.government, current.state)
                 IS DISTINCT FROM
                 (patch.power_state, patch.allegiance, patch.government, patch.system_state)
           )
      `,
      [
        systems.map((system) => system.systemId),
        systems.map((system) => system.power),
        systems.map((system) => system.powerState),
        systems.map((system) => system.allegiance),
        systems.map((system) => system.government),
        systems.map((system) => system.state),
        systems.map((system) => system.updatedAt),
        systems.map(() => observedAt),
      ],
    );
    const result = await client.query(
    `
      INSERT INTO powerplay_systems (
        system_id,
        power,
        power_state,
        allegiance,
        government,
        state,
        updated_at,
        last_seen_at
      )
      SELECT *
      FROM unnest(
        $1::bigint[],
        $2::text[],
        $3::text[],
        $4::text[],
        $5::text[],
        $6::text[],
        $7::timestamp with time zone[],
        $8::timestamp with time zone[]
      )
      ON CONFLICT (system_id, power) DO UPDATE
      SET
        power_state = CASE WHEN powerplay_systems.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.power_state ELSE powerplay_systems.power_state END,
        allegiance = CASE WHEN powerplay_systems.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.allegiance ELSE powerplay_systems.allegiance END,
        government = CASE WHEN powerplay_systems.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.government ELSE powerplay_systems.government END,
        state = CASE WHEN powerplay_systems.updated_at <= EXCLUDED.updated_at THEN EXCLUDED.state ELSE powerplay_systems.state END,
        updated_at = GREATEST(powerplay_systems.updated_at, EXCLUDED.updated_at),
        last_seen_at = GREATEST(powerplay_systems.last_seen_at, EXCLUDED.last_seen_at)
    `,
    [
      systems.map((system) => system.systemId),
      systems.map((system) => system.power),
      systems.map((system) => system.powerState),
      systems.map((system) => system.allegiance),
      systems.map((system) => system.government),
      systems.map((system) => system.state),
      systems.map((system) => system.updatedAt),
      systems.map(() => observedAt),
    ],
    );
    imported = result.rowCount ?? 0;
  });

  return imported;
}

function recordsPerSecond(records: number, startedAt: number): number {
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1_000));
  return Math.round(records / elapsedSeconds);
}

function logStationImportProgress(
  logger: Pick<Console, "log" | "warn">,
  stats: {
    readonly batchesPatched: number;
    readonly stationDuplicatesSkipped: number;
    readonly startedAt: number;
    readonly stationsImported: number;
    readonly stationsParsed: number;
    readonly stationsSkipped: number;
    readonly stationsWithoutImportedSystems: number;
  },
): void {
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - stats.startedAt) / 1_000));
  const recordsPerSecond = Math.round(stats.stationsParsed / elapsedSeconds);

  logger.log(
    [
      `Station import progress: parsed ${stats.stationsParsed.toLocaleString()}`,
      `imported ${stats.stationsImported.toLocaleString()}`,
      `missing systems ${stats.stationsWithoutImportedSystems.toLocaleString()}`,
      `duplicates ${stats.stationDuplicatesSkipped.toLocaleString()}`,
      `malformed ${stats.stationsSkipped.toLocaleString()}`,
      `batches ${stats.batchesPatched.toLocaleString()}`,
      `${recordsPerSecond.toLocaleString()} records/s`,
    ].join("; "),
  );
}

function logSystemImportProgress(
  logger: Pick<Console, "log" | "warn">,
  stats: {
    readonly batchesPatched: number;
    readonly startedAt: number;
    readonly systemDuplicatesSkipped: number;
    readonly systemsImported: number;
    readonly systemsParsed: number;
    readonly systemsSkipped: number;
  },
): void {
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - stats.startedAt) / 1_000));
  const recordsPerSecond = Math.round(stats.systemsParsed / elapsedSeconds);

  logger.log(
    [
      `System import progress: parsed ${stats.systemsParsed.toLocaleString()}`,
      `imported ${stats.systemsImported.toLocaleString()}`,
      `duplicates ${stats.systemDuplicatesSkipped.toLocaleString()}`,
      `malformed ${stats.systemsSkipped.toLocaleString()}`,
      `batches ${stats.batchesPatched.toLocaleString()}`,
      `${recordsPerSecond.toLocaleString()} records/s`,
    ].join("; "),
  );
}

function shouldLogStationImportProgress(stationsParsed: number): boolean {
  return shouldLogImportProgress(stationsParsed);
}

function shouldLogImportProgress(recordsParsed: number): boolean {
  return recordsParsed > 0 && recordsParsed % DEFAULT_PROGRESS_RECORDS === 0;
}

function isRecoverableImportDuplicateError(error: unknown): boolean {
  if (!isPlainObject(error)) {
    return false;
  }

  const code = error.code;

  return code === "23505" || code === "21000";
}

function formatImportError(error: unknown): string {
  if (!isPlainObject(error)) {
    return String(error);
  }

  const detail = typeof error.detail === "string" ? error.detail : undefined;
  const message = typeof error.message === "string" ? error.message : undefined;

  return detail ?? message ?? String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readNumberOrNull(value: unknown): number | null {
  return readNumber(value) ?? null;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readBooleanOrNull(value: unknown): boolean | null {
  return readBoolean(value) ?? null;
}

function readStringOrNull(value: unknown): string | null {
  return readString(value) ?? null;
}

function readDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }

  const timestamp = value.includes("T") ? value : value.replace(" ", "T");
  const withTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/u.test(timestamp)
    ? timestamp
    : `${timestamp}Z`;
  const date = new Date(withTimezone);

  return Number.isNaN(date.getTime()) || date.getTime() > Date.now()
    ? undefined
    : date.toISOString();
}
