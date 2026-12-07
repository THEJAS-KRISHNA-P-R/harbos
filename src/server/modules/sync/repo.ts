import type { DbPort } from '@server/ports/db.ts';

export async function findClientCommandInTx(
  tx: DbPort,
  tenantId: string,
  commandId: string
) {
  const res = await tx.query<{
    status: string;
    result_ref_id: string | null;
    quarantine_reason: string | null;
  }>(
    `SELECT status, result_ref_id, quarantine_reason
     FROM sync.client_commands
     WHERE command_id = $1 AND tenant_id = $2`,
    [commandId, tenantId]
  );
  return res.rows[0] ?? null;
}

export async function insertClientCommandInTx(
  tx: DbPort,
  params: {
    commandId: string;
    tenantId: string;
    deviceId: string;
    commandType?: 'TAG_LOT' | 'INSPECT_LOT' | 'ALLOCATE_SALE';
    status?: 'APPLIED' | 'QUARANTINED' | 'REJECTED';
    resultRefId?: string | null;
    quarantineReason?: string | null;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO sync.client_commands (
       command_id, tenant_id, device_id, command_type, status,
       result_ref_id, quarantine_reason, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      params.commandId,
      params.tenantId,
      params.deviceId,
      params.commandType ?? 'TAG_LOT',
      params.status ?? 'APPLIED',
      params.resultRefId ?? null,
      params.quarantineReason ?? null,
      params.nowIso,
    ]
  );
}

export async function runWithCommandSavepointInTx<T>(
  tx: DbPort,
  savepointName: string,
  work: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  if (!/^[a-z_][a-z0-9_]*$/i.test(savepointName)) {
    throw new Error(`Invalid savepoint identifier: ${savepointName}`);
  }
  await tx.exec(`SAVEPOINT ${savepointName}`);
  try {
    const value = await work();
    await tx.exec(`RELEASE SAVEPOINT ${savepointName}`);
    return { ok: true, value };
  } catch (error) {
    await tx.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    await tx.exec(`RELEASE SAVEPOINT ${savepointName}`);
    return { ok: false, error };
  }
}
