import type { DatabaseSync } from "node:sqlite";
import {
  createOmegaDurableTaskJournalRecord,
  filterOmegaDurableTaskJournalRecords,
  mergeOmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalFilter,
  type OmegaDurableTaskJournalPruneFilter,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";
import { withTransaction } from "../db/connection.js";
import { redactValue } from "../security/redact.js";
import { OrchestrationOwnershipError } from "./schema.js";

export class SqliteRepoNightmareJournalStore implements OmegaDurableTaskJournalStore {
  private readonly db: DatabaseSync;
  private readonly runId: string;
  private readonly expectedOwnerId: string;
  private readonly secretsToRedact: readonly string[];

  constructor(params: {
    readonly db: DatabaseSync;
    readonly runId: string;
    readonly expectedOwnerId: string;
    readonly secretsToRedact?: readonly string[];
  }) {
    this.db = params.db;
    this.runId = params.runId;
    this.expectedOwnerId = params.expectedOwnerId;
    this.secretsToRedact = params.secretsToRedact ?? [];
  }

  async save(
    input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord
  ): Promise<OmegaDurableTaskJournalRecord> {
    const candidate = createOmegaDurableTaskJournalRecord(input);
    return withTransaction(this.db, () => {
      const ownerRow = this.db
        .prepare(`SELECT owner_id, status FROM orchestration_runs WHERE run_id = ?`)
        .get(this.runId) as { owner_id: string | null; status: string } | undefined;

      if (!ownerRow || ownerRow.status !== "RUNNING" || ownerRow.owner_id !== this.expectedOwnerId) {
        throw new OrchestrationOwnershipError(
          `Refusing Omega tool journal write for ${this.runId}: expected owner ${this.expectedOwnerId}, actual ${ownerRow?.owner_id ?? "none"} (${ownerRow?.status ?? "missing"})`
        );
      }

      const existingRow = this.db
        .prepare(`SELECT record_json FROM omega_tool_journal WHERE idempotency_key = ?`)
        .get(candidate.idempotencyKey) as { record_json: string } | undefined;

      const existing = existingRow
        ? (JSON.parse(existingRow.record_json) as OmegaDurableTaskJournalRecord)
        : undefined;

      const merged = mergeOmegaDurableTaskJournalRecord(existing, candidate);
      const safeRecord = redactValue(
        merged,
        this.secretsToRedact
      ) as OmegaDurableTaskJournalRecord;
      const safeJson = JSON.stringify(safeRecord);

      this.db
        .prepare(
          `INSERT INTO omega_tool_journal (
             idempotency_key, record_id, task_id, epoch_id, step_id, step_kind,
             status, identity_fingerprint, fingerprint, record_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idempotency_key) DO UPDATE SET
             status = excluded.status,
             fingerprint = excluded.fingerprint,
             record_json = excluded.record_json,
             updated_at = excluded.updated_at`
        )
        .run(
          safeRecord.idempotencyKey,
          safeRecord.recordId,
          safeRecord.taskId,
          safeRecord.epochId,
          safeRecord.stepId,
          safeRecord.stepKind,
          safeRecord.status,
          safeRecord.identityFingerprint,
          safeRecord.fingerprint,
          safeJson,
          safeRecord.createdAt,
          safeRecord.updatedAt
        );

      return safeRecord;
    });
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    const row = this.db
      .prepare(`SELECT record_json FROM omega_tool_journal WHERE idempotency_key = ?`)
      .get(idempotencyKey) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as OmegaDurableTaskJournalRecord) : undefined;
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    const rows = this.db
      .prepare(`SELECT record_json FROM omega_tool_journal ORDER BY created_at ASC`)
      .all() as Array<{ record_json: string }>;
    const records = rows.map((r) => JSON.parse(r.record_json) as OmegaDurableTaskJournalRecord);
    return filterOmegaDurableTaskJournalRecords(records, filter);
  }

  async prune(filter?: OmegaDurableTaskJournalPruneFilter): Promise<number> {
    const terminalOnly = filter?.terminalOnly !== false;
    const rows = this.db
      .prepare(`SELECT idempotency_key, record_json FROM omega_tool_journal`)
      .all() as Array<{ idempotency_key: string; record_json: string }>;

    let removed = 0;
    withTransaction(this.db, () => {
      const del = this.db.prepare(`DELETE FROM omega_tool_journal WHERE idempotency_key = ?`);
      for (const row of rows) {
        const rec = JSON.parse(row.record_json) as OmegaDurableTaskJournalRecord;
        if (filter?.taskId !== undefined && rec.taskId !== filter.taskId) continue;
        if (filter?.epochId !== undefined && rec.epochId !== filter.epochId) continue;
        if (terminalOnly && rec.status === "started") continue;
        if (filter?.olderThanIso !== undefined && rec.updatedAt > filter.olderThanIso) continue;
        del.run(row.idempotency_key);
        removed++;
      }
    });
    return removed;
  }
}

export function listOmegaToolJournalRecords(
  db: DatabaseSync,
  runId: string
): OmegaDurableTaskJournalRecord[] {
  const rows = db
    .prepare(
      `SELECT record_json FROM omega_tool_journal WHERE task_id = ? ORDER BY created_at ASC`
    )
    .all(runId) as Array<{ record_json: string }>;
  return rows.map((r) => JSON.parse(r.record_json) as OmegaDurableTaskJournalRecord);
}
