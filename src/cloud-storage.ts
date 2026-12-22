/** One JSON document per student, kept in Postgres through a caller-supplied `sql` tag. */

// Some clients return jsonb as text, while older rows may already be objects.
const readJsonb = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) : value);

export interface IdentityRef {
  provider_id?: string;
  instance_id?: string;
  kind?: string;
  resource_id?: string;
}

/** A fixed storage key for a user of one provider and instance, else undefined. */
export function studentKey(
  ref: IdentityRef | undefined,
  { provider, instance, kind }: { provider: string; instance: string; kind: string },
): string | undefined {
  if (ref?.provider_id === provider && ref.instance_id === instance && ref.kind === kind && ref.resource_id) {
    return JSON.stringify([ref.provider_id, instance, ref.resource_id]);
  }
  return undefined;
}

export type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<Record<string, unknown>[]>) & {
  begin<T>(callback: (tx: Sql) => Promise<T>): PromiseLike<T>;
};

export interface StudentStore {
  /** The document, or null when the student has none. */
  read(student: string, document: string): Promise<unknown>;
  /** Saves unless a newer save already arrived. */
  save(student: string, document: string, data: unknown, startedAt?: Date): Promise<void>;
}

export function createStudentStore(sql: Sql, { now = () => new Date() } = {}): StudentStore {
  let schema: Promise<unknown> | undefined;
  function ready(): Promise<unknown> {
    // Serialize initialization across machines, and let a failed connection retry.
    schema ??= Promise.resolve(
      sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(826410732)`;
        await tx`
          CREATE TABLE IF NOT EXISTS student_documents (
            student_key text NOT NULL,
            document text NOT NULL,
            data jsonb NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (student_key, document)
          )
        `;
      }),
    ).catch((error: unknown) => {
      schema = undefined;
      throw error;
    });
    return schema;
  }

  return {
    async read(student, document) {
      await ready();
      const [row] = await sql`
        SELECT data FROM student_documents
        WHERE student_key = ${student} AND document = ${document}
      `;
      return row?.data === undefined ? null : readJsonb(row.data);
    },
    async save(student, document, data, startedAt = now()) {
      await ready();
      await sql`
        INSERT INTO student_documents (student_key, document, data, updated_at)
        VALUES (${student}, ${document}, ${JSON.stringify(data)}::jsonb, ${startedAt.toISOString()}::timestamptz)
        ON CONFLICT (student_key, document) DO UPDATE
        SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
        WHERE student_documents.updated_at <= EXCLUDED.updated_at
      `;
    },
  };
}
