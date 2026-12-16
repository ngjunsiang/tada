/**
 * In-memory {@link SessionStorageAdapter} — the JSON-in-memory reference
 * backend for headless tests. Records are stored as-given (references);
 * the IDB-shaped fake in the session tests clones on write, so the
 * storage-swap test catches any mutation-after-put hazard in the clients.
 */

import type {
  OutboxJournalEntry,
  ReplicaRecord,
  SessionStorageAdapter,
} from './types.js'

export class InMemorySessionStorage implements SessionStorageAdapter {
  private readonly records = new Map<string, ReplicaRecord>()
  private readonly outbox = new Map<string, OutboxJournalEntry>()
  private readonly meta = new Map<string, unknown>()

  async putReplicaRecord(record: ReplicaRecord): Promise<void> {
    this.records.set(record.uuid, record)
  }

  async putReplicaRecords(records: ReplicaRecord[]): Promise<void> {
    for (const record of records) this.records.set(record.uuid, record)
  }

  async getReplicaRecord(uuid: string): Promise<ReplicaRecord | null> {
    return this.records.get(uuid) ?? null
  }

  async deleteReplicaRecord(uuid: string): Promise<void> {
    this.records.delete(uuid)
  }

  async deleteReplicaRecords(uuids: string[]): Promise<void> {
    for (const uuid of uuids) this.records.delete(uuid)
  }

  async listReplicaRecords(): Promise<ReplicaRecord[]> {
    return [...this.records.values()]
  }

  async putOutboxEntry(entry: OutboxJournalEntry): Promise<void> {
    this.outbox.set(entry.effect_id, entry)
  }

  async getOutboxEntry(effectId: string): Promise<OutboxJournalEntry | null> {
    return this.outbox.get(effectId) ?? null
  }

  async listOutboxEntries(): Promise<OutboxJournalEntry[]> {
    return [...this.outbox.values()].sort((a, b) => a.seq - b.seq)
  }

  async getMeta(key: string): Promise<unknown> {
    return this.meta.has(key) ? this.meta.get(key) : null
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    this.meta.set(key, value)
  }

  /** Test helper: full read-out of the replica key space. */
  snapshotRecords(): Map<string, ReplicaRecord> {
    return this.records
  }

  /** Test helper: full read-out of the journal. */
  snapshotOutbox(): Map<string, OutboxJournalEntry> {
    return this.outbox
  }
}
