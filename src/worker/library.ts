import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env.ts'

/** Remembers which sessions exist. Everything about one is in its own object. */
export class Library extends DurableObject<Env> {
  readonly #sql = this.ctx.storage.sql

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#sql.exec('CREATE TABLE IF NOT EXISTS sessions (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE)')
  }

  async add(id: string): Promise<void> {
    this.#sql.exec('INSERT OR IGNORE INTO sessions (id) VALUES (?)', id)
  }

  /** Newest first. */
  async list(): Promise<string[]> {
    return this.#sql.exec<{ id: string }>('SELECT id FROM sessions ORDER BY n DESC').toArray().map((row) => row.id)
  }

  async remove(id: string): Promise<void> {
    this.#sql.exec('DELETE FROM sessions WHERE id = ?', id)
  }
}
