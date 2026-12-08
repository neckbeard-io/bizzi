// Fleet updates in hub.db (docs/fleet-updates.md §4–§5): the builds the hub holds, each track's target (and the
// one before it, for rollback), rollouts, and the machines whose node credential may publish fast builds.

import type { DatabaseSync } from 'node:sqlite';
import type { BuildSource, FleetBuildInfo, RolloutInfo, UpdateManifest } from '@bizzi/protocol';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS fleet_builds (
  version      TEXT PRIMARY KEY,
  commit_sha   TEXT NOT NULL,
  source       TEXT NOT NULL,
  published_at TEXT NOT NULL,
  published_by TEXT,
  machine_id   TEXT,
  manifest     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fleet_targets (
  track      TEXT PRIMARY KEY,
  version    TEXT NOT NULL,
  previous   TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fleet_rollouts (
  id         TEXT PRIMARY KEY,
  track      TEXT NOT NULL,
  version    TEXT NOT NULL,
  state      TEXT NOT NULL,
  started_at TEXT NOT NULL,
  data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fleet_rollouts_started ON fleet_rollouts (started_at);
CREATE TABLE IF NOT EXISTS fleet_publishers (
  machine_id TEXT PRIMARY KEY,
  added_by   TEXT,
  added_at   TEXT NOT NULL
);
`;

/** A build plus what the hub knows about who published it. */
export interface BuildRow extends FleetBuildInfo {
  /** The machine the publisher runs on (fast builds): the canary by default. */
  machineId?: string;
}

/** A rollout and the hub's bookkeeping for it. */
export interface RolloutRecord {
  info: RolloutInfo;
  /** Machine id → when `update.apply` was sent (ms). */
  sent: Record<string, number>;
  /** Machines in mode `ask` whose user said go. */
  approved: string[];
}

export interface TrackTarget {
  version: string;
  previous?: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;

function buildFromRow(r: Row): BuildRow {
  const b: BuildRow = {
    version: r.version as string,
    commit: r.commit_sha as string,
    source: r.source as BuildSource,
    publishedAt: r.published_at as string,
    manifest: JSON.parse(r.manifest as string) as UpdateManifest,
  };
  if (r.published_by) b.publishedBy = r.published_by as string;
  if (r.machine_id) b.machineId = r.machine_id as string;
  return b;
}

export class FleetTable {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(SCHEMA);
  }

  // --- builds -----------------------------------------------------------------------------------

  putBuild(b: BuildRow): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_builds (version, commit_sha, source, published_at, published_by, machine_id, manifest) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(version) DO UPDATE SET commit_sha = excluded.commit_sha, source = excluded.source, published_at = excluded.published_at,
           published_by = excluded.published_by, machine_id = excluded.machine_id, manifest = excluded.manifest`,
      )
      .run(b.version, b.commit, b.source, b.publishedAt, b.publishedBy ?? null, b.machineId ?? null, JSON.stringify(b.manifest));
  }

  getBuild(version: string): BuildRow | undefined {
    const r = this.#db.prepare('SELECT * FROM fleet_builds WHERE version = ?').get(version) as Row | undefined;
    return r ? buildFromRow(r) : undefined;
  }

  /** Newest first. */
  listBuilds(): BuildRow[] {
    return (this.#db.prepare('SELECT * FROM fleet_builds ORDER BY published_at DESC, version DESC').all() as Row[]).map(buildFromRow);
  }

  deleteBuild(version: string): void {
    this.#db.prepare('DELETE FROM fleet_builds WHERE version = ?').run(version);
  }

  // --- targets ----------------------------------------------------------------------------------

  targets(): Record<string, TrackTarget> {
    const out: Record<string, TrackTarget> = {};
    for (const r of this.#db.prepare('SELECT * FROM fleet_targets ORDER BY track').all() as Row[]) {
      const t: TrackTarget = { version: r.version as string, updatedAt: r.updated_at as string };
      if (r.previous) t.previous = r.previous as string;
      out[r.track as string] = t;
    }
    return out;
  }

  /** Make `version` the target of `track`; the old target becomes `previous` (unless it is the same build). */
  setTarget(track: string, version: string, at: string): TrackTarget {
    const cur = this.targets()[track];
    const t: TrackTarget = { version, updatedAt: at };
    const previous = cur && cur.version !== version ? cur.version : cur?.previous;
    if (previous) t.previous = previous;
    this.#db
      .prepare(
        `INSERT INTO fleet_targets (track, version, previous, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(track) DO UPDATE SET version = excluded.version, previous = excluded.previous, updated_at = excluded.updated_at`,
      )
      .run(track, version, t.previous ?? null, at);
    return t;
  }

  // --- rollouts ---------------------------------------------------------------------------------

  putRollout(r: RolloutRecord): void {
    this.#db
      .prepare(
        `INSERT INTO fleet_rollouts (id, track, version, state, started_at, data) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state, data = excluded.data`,
      )
      .run(r.info.id, r.info.track, r.info.version, r.info.state, r.info.startedAt, JSON.stringify(r));
  }

  getRollout(id: string): RolloutRecord | undefined {
    const r = this.#db.prepare('SELECT data FROM fleet_rollouts WHERE id = ?').get(id) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as RolloutRecord) : undefined;
  }

  /** Newest first. */
  listRollouts(limit = 50): RolloutRecord[] {
    const rows = this.#db.prepare('SELECT data FROM fleet_rollouts ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as RolloutRecord);
  }

  /** Rollouts that are running or paused, oldest first. */
  activeRollouts(): RolloutRecord[] {
    const rows = this.#db
      .prepare("SELECT data FROM fleet_rollouts WHERE state IN ('running', 'paused') ORDER BY started_at, rowid")
      .all() as { data: string }[];
    return rows.map((r) => JSON.parse(r.data) as RolloutRecord);
  }

  /** The newest rollout of `version` on `track`. */
  latestRollout(track: string, version: string): RolloutRecord | undefined {
    const r = this.#db
      .prepare('SELECT data FROM fleet_rollouts WHERE track = ? AND version = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
      .get(track, version) as { data: string } | undefined;
    return r ? (JSON.parse(r.data) as RolloutRecord) : undefined;
  }

  // --- publishers -------------------------------------------------------------------------------

  publishers(): string[] {
    return (this.#db.prepare('SELECT machine_id FROM fleet_publishers ORDER BY machine_id').all() as { machine_id: string }[]).map((r) => r.machine_id);
  }

  isPublisher(machineId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM fleet_publishers WHERE machine_id = ?').get(machineId) !== undefined;
  }

  setPublishers(machineIds: string[], by: string, at: string): void {
    this.#db.exec('DELETE FROM fleet_publishers');
    const ins = this.#db.prepare('INSERT OR IGNORE INTO fleet_publishers (machine_id, added_by, added_at) VALUES (?, ?, ?)');
    for (const id of machineIds) ins.run(id, by, at);
  }
}
