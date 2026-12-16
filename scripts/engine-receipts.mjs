/**
 * Durable per-source-machine Engine Receipt Store (Node 24 built-in `node:sqlite`).
 *
 * Schema v2 invariants:
 * 1. Versioned migration (`PRAGMA user_version = 2`):
 *    - Migrates legacy `host_acked` -> `written_to_host`.
 *    - Isolates any legacy v1 `confirmed_not_sent` row into `legacy_unverified`
 *      (`canAutoDispatch: false`, rejected by `claimDispatch`) because v1 could
 *      downgrade post-stdin operations on DB error.
 *    - Sets `text_claim_eligible = 0` on legacy rows (which lacked overlap/attachment tracking).
 * 2. Immutable `operationId` binding on `(engineKey, sourceSessionId, method, turn, inputDigest)`.
 * 3. Single-winner atomic `claimDispatch` (`state IN ('prepared', 'confirmed_not_sent') -> 'writing'`,
 *    checking `changes === 1`) across independent Broker OS processes.
 * 4. Persistent overlap taint (`text_claim_eligible`): if two operations ever overlap in
 *    `('writing', 'in_flight', 'engine_exited_unverified')` on the same session, OR if a neighbor
 *    settles via RPC without having claimed its transcript event while another operation is active,
 *    text-only attribution is permanently disabled (`text_claim_eligible = 0`) so B can NEVER steal
 *    A's unclaimed record after A settles first.
 * 5. Explicit `operationId` in `recordNativeResponse` / `recordOversizedResponse` NEVER falls back
 *    to `(engineGeneration, wireId)`, and settled states are strictly immutable.
 * 6. Honest durability: unpersisted in-memory responses surface as `settled_unpersisted` (`persisted: false`),
 *    never pretending cross-crash replayability before SQLite commits.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const RECEIPTS_SCHEMA_VERSION = 2;

// Empty keys belonged to the original unqualified Antigravity broker.
const nativeEngineKeys = ['', 'agy', 'antigravity', 'antigravity-cli', 'antigravity-desktop'];

export function isNativeAntigravity(engineKey) {
  return typeof engineKey !== 'string' || nativeEngineKeys.includes(engineKey.trim().toLowerCase().split(':', 1)[0]);
}

// A recovery candidate may carry a qualified engine key, e.g. "cursor:<session>".
export const brokerEngineSql = `lower(substr(trim(engine_key) || ':', 1, instr(trim(engine_key) || ':', ':') - 1))
  NOT IN (${nativeEngineKeys.map(key => `'${key}'`).join(', ')})`;

function monoNowNs() {
  return process.hrtime.bigint().toString();
}

export function canonicalizeInput(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeInput);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = canonicalizeInput(value[key]);
  }
  return out;
}

export function computeInputDigest(input) {
  const canonical = JSON.stringify(canonicalizeInput(input ?? null));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function extractPromptMeta(params) {
  if (!params || typeof params !== 'object') return { normalizedText: '', hasAttachments: false };
  let hasAttachments = (Array.isArray(params.attachments) && params.attachments.length > 0)
    || (Array.isArray(params.images) && params.images.length > 0);
  const finish = rawText => ({ normalizedText: rawText.replace(/\r\n/g, '\n').trim(), hasAttachments });
  if (typeof params.text === 'string') {
    return finish(params.text);
  }
  if (typeof params.content === 'string') {
    return finish(params.content);
  }
  if (Array.isArray(params.prompt)) {
    const parts = [];
    for (const block of params.prompt) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        } else {
          hasAttachments = true;
        }
      }
    }
    return finish(parts.join('\n'));
  }
  if (typeof params.prompt === 'string') {
    return finish(params.prompt);
  }
  return finish('');
}

export function extractNormalizedPromptText(params) {
  return extractPromptMeta(params).normalizedText;
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function formatOperationRow(row) {
  if (!row) return null;
  return {
    operationId: row.operation_id,
    engineKey: row.engine_key,
    sourceSessionId: row.source_session_id,
    engineGeneration: row.engine_generation,
    attempt: row.attempt,
    wireId: row.wire_id ?? null,
    method: row.method,
    turn: row.turn ?? null,
    inputDigest: row.input_digest,
    normalizedText: row.normalized_text ?? '',
    hasAttachments: Boolean(row.has_attachments),
    textClaimEligible: Boolean(row.text_claim_eligible),
    schemaOriginVersion: row.schema_origin_version ?? 1,
    watermark: parseJsonSafe(row.watermark_json),
    state: row.state,
    stopReason: row.stop_reason ?? null,
    stopReasonMissing: Boolean(row.stop_reason_missing),
    result: parseJsonSafe(row.result_json),
    errorCode: row.error_code ?? null,
    evidenceSource: row.evidence_source ?? null,
    evidence: parseJsonSafe(row.evidence_json),
    writtenToHost: Boolean(row.written_to_host),
    exclusiveWriter: Boolean(row.exclusive_writer),
    createdMonoNs: row.created_mono_ns,
    writtenMonoNs: row.written_mono_ns ?? null,
    settledMonoNs: row.settled_mono_ns ?? null,
    exitedMonoNs: row.exited_mono_ns ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createEngineReceiptStore(dbPath = ':memory:', options = {}) {
  const ownsDb = !options.db;
  if (ownsDb && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = options.db || new DatabaseSync(dbPath);
  if (ownsDb) {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          db.exec('PRAGMA journal_mode = WAL;');
          db.exec('PRAGMA synchronous = FULL;');
          break;
        } catch (err) {
          const isBusy = err?.errcode === 5 || err?.errcode === 6 || /database is locked/i.test(String(err?.message || ''));
          if (!isBusy || attempt === 7) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
        }
      }
    }
  }

  const runInTx = (fn) => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const value = fn();
      db.exec('COMMIT;');
      return value;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  };

  // Versioned schema bootstrap & legacy v1 isolation migration
  runInTx(() => {
    const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    const opsTableExists = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get(),
    );

    db.exec(`
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        engine_key TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        engine_generation TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        wire_id INTEGER,
        method TEXT NOT NULL,
        turn INTEGER,
        input_digest TEXT NOT NULL,
        normalized_text TEXT,
        has_attachments INTEGER NOT NULL DEFAULT 0,
        text_claim_eligible INTEGER NOT NULL DEFAULT 1,
        schema_origin_version INTEGER NOT NULL DEFAULT 2,
        watermark_json TEXT,
        state TEXT NOT NULL,
        stop_reason TEXT,
        stop_reason_missing INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        error_code TEXT,
        evidence_source TEXT,
        evidence_json TEXT,
        written_to_host INTEGER NOT NULL DEFAULT 0,
        exclusive_writer INTEGER NOT NULL DEFAULT 0,
        created_mono_ns TEXT NOT NULL,
        written_mono_ns TEXT,
        settled_mono_ns TEXT,
        exited_mono_ns TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claimed_evidence (
        source_session_id TEXT NOT NULL,
        native_event_id TEXT NOT NULL,
        operation_id TEXT NOT NULL UNIQUE,
        claimed_at INTEGER NOT NULL,
        PRIMARY KEY (source_session_id, native_event_id),
        FOREIGN KEY (operation_id) REFERENCES operations(operation_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS engine_exits (
        engine_generation TEXT PRIMARY KEY,
        engine_key TEXT NOT NULL,
        pid INTEGER,
        started_at INTEGER,
        exited_at INTEGER NOT NULL,
        exited_mono_ns TEXT NOT NULL,
        code INTEGER,
        signal TEXT
      );

      CREATE TABLE IF NOT EXISTS session_epochs (
        source_session_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_operations_session_state
        ON operations (source_session_id, state, created_at);
      CREATE INDEX IF NOT EXISTS idx_operations_gen_wire
        ON operations (engine_generation, wire_id);
    `);

    if (opsTableExists && userVersion < RECEIPTS_SCHEMA_VERSION) {
      const existingCols = new Set(db.prepare('PRAGMA table_info(operations)').all().map(c => c.name));
      if (!existingCols.has('written_to_host')) {
        db.exec('ALTER TABLE operations ADD COLUMN written_to_host INTEGER NOT NULL DEFAULT 0;');
      }
      if (!existingCols.has('has_attachments')) {
        db.exec('ALTER TABLE operations ADD COLUMN has_attachments INTEGER NOT NULL DEFAULT 0;');
      }
      if (!existingCols.has('text_claim_eligible')) {
        db.exec('ALTER TABLE operations ADD COLUMN text_claim_eligible INTEGER NOT NULL DEFAULT 0;');
      }
      if (!existingCols.has('schema_origin_version')) {
        db.exec('ALTER TABLE operations ADD COLUMN schema_origin_version INTEGER NOT NULL DEFAULT 1;');
      }
      if (existingCols.has('host_acked')) {
        db.exec(`UPDATE operations SET written_to_host = host_acked WHERE host_acked = 1 AND ${brokerEngineSql}`);
      }
      // Legacy v1 rows had untrusted `confirmed_not_sent` AND untrusted `prepared` (v1 could write
      // stdin even if markWriting failed and then crash leaving `prepared` on disk!): isolate BOTH
      // into `legacy_unverified` (no auto-dispatch) and disable text-only claiming on all pre-v2 rows.
      db.exec(`
        UPDATE operations
        SET state = 'legacy_unverified',
            evidence_source = 'legacy_v1_untrusted_pre_dispatch',
            text_claim_eligible = 0
        WHERE ${brokerEngineSql} AND schema_origin_version < 2
          AND state IN ('confirmed_not_sent', 'prepared');
      `);
      db.exec(`
        UPDATE operations
        SET text_claim_eligible = 0
        WHERE ${brokerEngineSql} AND schema_origin_version < 2;
      `);
    }

    if (userVersion < RECEIPTS_SCHEMA_VERSION) {
      db.exec(`PRAGMA user_version = ${RECEIPTS_SCHEMA_VERSION};`);
    }
  });

  let closed = false;

  const stmtGetOp = db.prepare('SELECT * FROM operations WHERE operation_id = ? LIMIT 1');
  const stmtFindByGenWire = db.prepare(
    'SELECT * FROM operations WHERE engine_generation = ? AND wire_id = ? LIMIT 1',
  );
  const stmtCountUnresolved = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM operations o
    LEFT JOIN claimed_evidence c ON c.operation_id = o.operation_id
    WHERE o.source_session_id = ?
      AND o.state IN ('writing', 'in_flight', 'engine_exited_unverified', 'legacy_unverified')
      AND c.operation_id IS NULL
  `);
  const stmtCountActiveOther = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM operations
    WHERE source_session_id = ?
      AND operation_id <> ?
      AND state IN ('writing', 'in_flight', 'engine_exited_unverified', 'legacy_unverified')
  `);
  const stmtCountPriorUnclaimedSameText = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM operations o
    LEFT JOIN claimed_evidence c ON c.operation_id = o.operation_id
    WHERE o.source_session_id = ?
      AND o.operation_id <> ?
      AND o.normalized_text = ?
      AND o.normalized_text <> ''
      AND o.state IN ('settled', 'settled_oversized')
      AND c.operation_id IS NULL
  `);
  const stmtTaintSessionActiveTextClaim = db.prepare(`
    UPDATE operations
    SET text_claim_eligible = 0,
        updated_at = ?
    WHERE source_session_id = ?
      AND state IN ('writing', 'in_flight', 'engine_exited_unverified', 'legacy_unverified')
  `);
  const stmtTaintOtherActiveTextClaim = db.prepare(`
    UPDATE operations
    SET text_claim_eligible = 0,
        updated_at = ?
    WHERE source_session_id = ?
      AND operation_id <> ?
      AND state IN ('writing', 'in_flight', 'engine_exited_unverified', 'legacy_unverified')
  `);
  const stmtInsertOp = db.prepare(`
    INSERT INTO operations (
      operation_id, engine_key, source_session_id, engine_generation, attempt,
      wire_id, method, turn, input_digest, normalized_text, has_attachments,
      text_claim_eligible, schema_origin_version, watermark_json,
      state, stop_reason, stop_reason_missing, result_json, error_code,
      evidence_source, evidence_json, written_to_host, exclusive_writer,
      created_mono_ns, written_mono_ns, settled_mono_ns, exited_mono_ns,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, 0,
      NULL, ?, ?, ?, ?, ?,
      ?, ${RECEIPTS_SCHEMA_VERSION}, ?,
      'prepared', NULL, 0, NULL, NULL,
      'broker_pre_write', NULL, 0, ?,
      ?, NULL, NULL, NULL,
      ?, ?
    )
  `);
  // Atomic single-winner dispatch claim: ONLY v2 'prepared' or v2 'confirmed_not_sent' may win!
  const stmtGetSessionEpoch = db.prepare('SELECT epoch FROM session_epochs WHERE source_session_id = ? LIMIT 1');
  const stmtBumpSessionEpoch = db.prepare(`
    INSERT INTO session_epochs (source_session_id, epoch, updated_at)
    VALUES (?, 1, ?)
    ON CONFLICT(source_session_id) DO UPDATE SET
      epoch = epoch + 1,
      updated_at = excluded.updated_at
  `);
  const stmtClaimDispatch = db.prepare(`
    UPDATE operations
    SET state = 'writing',
        wire_id = ?,
        engine_generation = ?,
        attempt = attempt + 1,
        watermark_json = CASE WHEN ? IS NOT NULL THEN ? ELSE watermark_json END,
        text_claim_eligible = CASE WHEN ? = 0 THEN 0 ELSE text_claim_eligible END,
        evidence_json = NULL,
        error_code = NULL,
        evidence_source = 'broker_pre_write',
        written_mono_ns = ?,
        updated_at = ?
    WHERE operation_id = ?
      AND schema_origin_version >= ${RECEIPTS_SCHEMA_VERSION}
      AND state IN ('prepared', 'confirmed_not_sent')
  `);
  const stmtMarkInFlight = db.prepare(`
    UPDATE operations
    SET state = 'in_flight',
        updated_at = ?
    WHERE operation_id = ?
      AND engine_generation = ?
      AND wire_id = ?
      AND state = 'writing'
  `);
  // Strict irreversible barrier: ONLY 'prepared' (never 'writing') may transition to 'confirmed_not_sent'.
  const stmtMarkNotSent = db.prepare(`
    UPDATE operations
    SET state = 'confirmed_not_sent',
        error_code = ?,
        evidence_source = ?,
        updated_at = ?
    WHERE operation_id = ?
      AND state = 'prepared'
  `);
  // Explicit upstream pre-admission rejection (e.g. engine confirmed "running prompt is being cancelled"):
  // strictly requires matching (operation_id, engine_generation, wire_id) and does NOT alter markConfirmedNotSent.
  const stmtRecordPreAdmissionRejection = db.prepare(`
    UPDATE operations
    SET state = 'confirmed_not_sent',
        error_code = ?,
        evidence_source = 'engine_pre_admission_rejected',
        updated_at = ?
    WHERE operation_id = ?
      AND engine_generation = ?
      AND wire_id = ?
      AND state IN ('writing', 'in_flight')
  `);
  const stmtRecordResponse = db.prepare(`
    UPDATE operations
    SET state = 'settled',
        stop_reason = ?,
        stop_reason_missing = ?,
        result_json = ?,
        error_code = ?,
        evidence_source = 'broker_response',
        settled_mono_ns = ?,
        updated_at = ?
    WHERE operation_id = ?
      AND engine_generation = ?
      AND wire_id = ?
      AND state IN ('writing', 'in_flight', 'confirmed_received', 'engine_exited_unverified')
  `);
  const stmtRecordOversized = db.prepare(`
    UPDATE operations
    SET state = 'settled_oversized',
        stop_reason = NULL,
        stop_reason_missing = 1,
        result_json = ?,
        error_code = 'RESPONSE_TOO_LARGE',
        evidence_source = 'broker_response_oversized',
        settled_mono_ns = ?,
        updated_at = ?
    WHERE operation_id = ?
      AND engine_generation = ?
      AND wire_id = ?
      AND state IN ('writing', 'in_flight', 'confirmed_received', 'engine_exited_unverified')
  `);
  const stmtMarkWrittenToHost = db.prepare(`
    UPDATE operations
    SET written_to_host = 1,
        updated_at = ?
    WHERE operation_id = ?
  `);
  const stmtInsertExit = db.prepare(`
    INSERT OR REPLACE INTO engine_exits (
      engine_generation, engine_key, pid, started_at, exited_at, exited_mono_ns, code, signal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtStampExitedOps = db.prepare(`
    UPDATE operations
    SET exited_mono_ns = COALESCE(exited_mono_ns, ?),
        updated_at = ?
    WHERE engine_generation = ? AND ${brokerEngineSql}
      AND state IN ('writing', 'in_flight')
  `);
  const stmtGetExit = db.prepare('SELECT * FROM engine_exits WHERE engine_generation = ? LIMIT 1');
  const stmtFindClaimByEvent = db.prepare(
    'SELECT operation_id FROM claimed_evidence WHERE source_session_id = ? AND native_event_id = ? LIMIT 1',
  );
  const stmtFindClaimByOp = db.prepare(
    'SELECT native_event_id FROM claimed_evidence WHERE operation_id = ? LIMIT 1',
  );
  const stmtInsertClaim = db.prepare(`
    INSERT INTO claimed_evidence (source_session_id, native_event_id, operation_id, claimed_at)
    VALUES (?, ?, ?, ?)
  `);
  const stmtListClaimsBySession = db.prepare(
    'SELECT native_event_id, operation_id FROM claimed_evidence WHERE source_session_id = ?',
  );
  const stmtAttachEvidenceConfirmed = db.prepare(`
    UPDATE operations
    SET state = CASE WHEN state IN ('settled', 'settled_oversized') THEN state ELSE 'confirmed_received' END,
        evidence_source = CASE WHEN state IN ('settled', 'settled_oversized') THEN evidence_source ELSE ? END,
        evidence_json = ?,
        updated_at = ?
    WHERE operation_id = ?
  `);
  const stmtMarkExitedUnverified = db.prepare(`
    UPDATE operations
    SET state = 'engine_exited_unverified',
        evidence_source = ?,
        evidence_json = ?,
        updated_at = ?
    WHERE operation_id = ?
      AND state IN ('writing', 'in_flight', 'engine_exited_unverified')
  `);
  const stmtListBySession = db.prepare(
    'SELECT * FROM operations WHERE source_session_id = ? ORDER BY created_at ASC, rowid ASC',
  );

  function assertImmutableBinding(existing, expected) {
    const mismatch = [];
    if (existing.engine_key !== expected.engineKey) mismatch.push(`engineKey:${existing.engine_key}!=${expected.engineKey}`);
    if (existing.source_session_id !== expected.sourceSessionId) mismatch.push(`sourceSessionId:${existing.source_session_id}!=${expected.sourceSessionId}`);
    if (existing.method !== expected.method) mismatch.push(`method:${existing.method}!=${expected.method}`);
    const existingTurn = existing.turn ?? null;
    const expectedTurn = expected.turn ?? null;
    if (existingTurn !== expectedTurn) mismatch.push(`turn:${existingTurn}!=${expectedTurn}`);
    if (existing.input_digest !== expected.inputDigest) mismatch.push('inputDigest');
    if (mismatch.length > 0) {
      const err = new Error(`operationId ${existing.operation_id} conflicts on immutable fields (${mismatch.join(', ')})`);
      err.code = 'OPERATION_ID_CONFLICT';
      throw err;
    }
  }

  const stmtHasAnySessionTranscript = db.prepare(`
    SELECT 1 AS hit FROM operations
    WHERE source_session_id = ?
      AND (
        watermark_json LIKE '%"exists":true%'
        OR watermark_json LIKE '%"transientMissingOnExistingSession":true%'
        OR evidence_json LIKE '%"observedPostDispatchFile":true%'
      )
    UNION
    SELECT 1 AS hit FROM claimed_evidence
    WHERE source_session_id = ?
    LIMIT 1
  `);

  // P0 #1, P0 #2 & P1 #3 (Round 32/33):
  // - New `watermarkVersion === 2` `exists: false` operations ALREADY ran `sanitizeWatermarkForExistingSession`
  //   authoritatively inside `BEGIN IMMEDIATE` at dispatch time (`prepare`/`claimDispatch`), so they NEVER
  //   suffer retroactive taint from a later operation or later `claimed_evidence`!
  // - Legacy pre-upgrade `exists: false` rows (missing `watermarkVersion: 2`) NEVER ran dispatch-time checks,
  //   and cross-boot `hrtime` has no common epoch -> fail closed unconditionally whenever ANY other operation
  //   on the same session has a transcript, `transientMissingOnExistingSession: true`, or claimed evidence!
  const stmtHasOtherOpSessionTranscriptLegacy = db.prepare(`
    SELECT 1 AS hit FROM operations
    WHERE source_session_id = ?
      AND operation_id != ?
      AND (
        watermark_json LIKE '%"exists":true%'
        OR watermark_json LIKE '%"transientMissingOnExistingSession":true%'
        OR evidence_json LIKE '%"observedPostDispatchFile":true%'
      )
    UNION
    SELECT 1 AS hit FROM claimed_evidence
    WHERE source_session_id = ?
      AND operation_id != ?
    LIMIT 1
  `);

  function isLegacyExistsFalseMissingHistory(op) {
    if (!op || !op.watermark || typeof op.watermark !== 'object') return false;
    if (op.watermark.exists !== false) return false;
    if (op.watermark.watermarkVersion === 2) return false;
    return Boolean(
      stmtHasOtherOpSessionTranscriptLegacy.get(op.sourceSessionId, op.operationId, op.sourceSessionId, op.operationId),
    );
  }

  function sanitizeWatermarkForExistingSession(normSessionId, operationId, wm) {
    if (!wm || typeof wm !== 'object' || wm.exists !== false) {
      return { effectiveWatermark: wm, transientMissing: false };
    }
    const hasPrior = Boolean(stmtHasAnySessionTranscript.get(normSessionId, normSessionId));
    if (!hasPrior) {
      return { effectiveWatermark: wm, transientMissing: false };
    }
    return {
      effectiveWatermark: {
        ...wm,
        captureIncomplete: true,
        transientMissingOnExistingSession: true,
      },
      transientMissing: true,
    };
  }

  function prepareOperationInTx({
    operationId,
    engineKey,
    sourceSessionId,
    engineGeneration,
    method = 'session/prompt',
    turn = null,
    inputDigest,
    normalizedText = '',
    hasAttachments = false,
    attachmentsVerifiable = false,
    watermark = null,
    exclusiveWriter = false,
  }) {
    if (typeof operationId !== 'string' || !operationId) {
      throw new Error('operationId is required');
    }
    const normEngineKey = String(engineKey || 'antigravity');
    const normSessionId = String(sourceSessionId || '');
    const normMethod = String(method || 'session/prompt');
    const normTurn = typeof turn === 'number' ? turn : null;
    const digest = typeof inputDigest === 'string' && inputDigest
      ? inputDigest
      : computeInputDigest({ method: normMethod, sourceSessionId: normSessionId, normalizedText, hasAttachments });

    const existing = stmtGetOp.get(operationId);
    if (existing) {
      assertImmutableBinding(existing, {
        engineKey: normEngineKey,
        sourceSessionId: normSessionId,
        method: normMethod,
        turn: normTurn,
        inputDigest: digest,
      });
      return {
        created: false,
        concurrentUnresolvedCount: Number(stmtCountUnresolved.get(normSessionId)?.cnt ?? 0),
        operation: formatOperationRow(existing),
      };
    }
    const concurrentUnresolvedCount = Number(stmtCountUnresolved.get(normSessionId)?.cnt ?? 0);
    const { effectiveWatermark, transientMissing } = sanitizeWatermarkForExistingSession(normSessionId, operationId, watermark);
    const now = Date.now();
    const mono = monoNowNs();
    const initialTextEligible = (
      exclusiveWriter === true
      && (!hasAttachments || attachmentsVerifiable === true)
      && concurrentUnresolvedCount === 0
      && !transientMissing
      && effectiveWatermark?.captureIncomplete !== true
    ) ? 1 : 0;
    stmtInsertOp.run(
      operationId,
      normEngineKey,
      normSessionId,
      String(engineGeneration || ''),
      normMethod,
      normTurn,
      digest,
      typeof normalizedText === 'string' ? normalizedText : '',
      hasAttachments ? 1 : 0,
      initialTextEligible,
      effectiveWatermark ? JSON.stringify(effectiveWatermark) : null,
      exclusiveWriter === true ? 1 : 0,
      mono,
      now,
      now,
    );
    return {
      created: true,
      concurrentUnresolvedCount,
      operation: formatOperationRow(stmtGetOp.get(operationId)),
    };
  }

  function prepareOperation(args) {
    return runInTx(() => prepareOperationInTx(args));
  }

  function getSessionEpoch(sourceSessionId) {
    return Number(stmtGetSessionEpoch.get(String(sourceSessionId || ''))?.epoch ?? 0);
  }

  function claimDispatchInTx({
    operationId,
    wireId,
    engineGeneration,
    watermark = null,
    expectedSessionEpoch = undefined,
    forceTaintTextClaim = false,
  }) {
    const existing = stmtGetOp.get(operationId);
    if (!existing) return { won: false, operation: null };
    const currentEpoch = Number(stmtGetSessionEpoch.get(existing.source_session_id)?.epoch ?? 0);
    if (
      expectedSessionEpoch !== undefined
      && Number(expectedSessionEpoch) !== currentEpoch
      && !forceTaintTextClaim
    ) {
      return {
        won: false,
        staleWatermarkEpoch: true,
        currentEpoch,
        operation: formatOperationRow(existing),
      };
    }
    const now = Date.now();
    const activeOthers = Number(stmtCountActiveOther.get(existing.source_session_id, operationId)?.cnt ?? 0);
    const priorUnclaimedSameText = Number(
      stmtCountPriorUnclaimedSameText.get(existing.source_session_id, operationId, existing.normalized_text ?? '')?.cnt ?? 0,
    );
    const { effectiveWatermark, transientMissing } = sanitizeWatermarkForExistingSession(existing.source_session_id, operationId, watermark);
    const existingWm = parseJsonSafe(existing.watermark_json);
    const keepTextEligible = (
      !forceTaintTextClaim
      && activeOthers === 0
      && priorUnclaimedSameText === 0
      && !transientMissing
      && effectiveWatermark?.captureIncomplete !== true
      && (effectiveWatermark ? true : existingWm?.captureIncomplete !== true)
    ) ? 1 : 0;
    const wmJson = effectiveWatermark ? JSON.stringify(effectiveWatermark) : null;
    const res = stmtClaimDispatch.run(
      typeof wireId === 'number' ? wireId : null,
      String(engineGeneration || ''),
      wmJson,
      wmJson,
      keepTextEligible,
      monoNowNs(),
      now,
      operationId,
    );
    const won = Number(res.changes) === 1;
    if (won) {
      stmtBumpSessionEpoch.run(existing.source_session_id, now);
      if (activeOthers > 0) {
        stmtTaintSessionActiveTextClaim.run(now, existing.source_session_id);
      }
    }
    return { won, staleWatermarkEpoch: false, currentEpoch: won ? currentEpoch + 1 : currentEpoch, operation: formatOperationRow(stmtGetOp.get(operationId)) };
  }

  function claimDispatch(args) {
    return runInTx(() => claimDispatchInTx(args));
  }

  function recordPreAdmissionRejectionInTx({ operationId, engineGeneration, wireId, errorCode = 'UPSTREAM_PRE_ADMISSION_REJECTED' }) {
    const now = Date.now();
    const res = stmtRecordPreAdmissionRejection.run(
      String(errorCode || 'UPSTREAM_PRE_ADMISSION_REJECTED'),
      now,
      String(operationId || ''),
      String(engineGeneration || ''),
      wireId,
    );
    return { updated: Number(res.changes) === 1, operation: formatOperationRow(stmtGetOp.get(operationId)) };
  }

  function recordPreAdmissionRejection(args) {
    return runInTx(() => recordPreAdmissionRejectionInTx(args));
  }

  function markInFlight({ operationId, engineGeneration, wireId }) {
    return runInTx(() => {
      const res = stmtMarkInFlight.run(Date.now(), operationId, String(engineGeneration || ''), wireId);
      return { updated: Number(res.changes) === 1, operation: formatOperationRow(stmtGetOp.get(operationId)) };
    });
  }

  function markConfirmedNotSent({ operationId, errorCode = 'PRE_WRITE_FAILED', evidenceSource = 'broker_pre_write' }) {
    return runInTx(() => {
      const res = stmtMarkNotSent.run(
        errorCode ? String(errorCode) : null,
        String(evidenceSource),
        Date.now(),
        operationId,
      );
      return { updated: Number(res.changes) === 1, operation: formatOperationRow(stmtGetOp.get(operationId)) };
    });
  }

  function resolveTargetForResponse(operationId, engineGeneration, wireId) {
    // Strict interface contract: when explicit operationId is provided, NEVER fall back to (generation, wireId)!
    if (typeof operationId === 'string' && operationId.length > 0) {
      return stmtGetOp.get(operationId);
    }
    if (engineGeneration && typeof wireId === 'number') {
      return stmtFindByGenWire.get(String(engineGeneration), wireId);
    }
    return null;
  }

  function recordNativeResponse({
    operationId = null,
    engineGeneration,
    wireId,
    result = undefined,
    error = undefined,
    stopReason = null,
    stopReasonMissing = false,
    errorCode = null,
  }) {
    return runInTx(() => {
      const row = resolveTargetForResponse(operationId, engineGeneration, wireId);
      if (!row) return { applied: false, operation: null };
      const payload = error !== undefined ? { error } : { result };
      const rawStopReason = typeof stopReason === 'string' && stopReason.length > 0 ? stopReason : null;
      const missingFlag = error === undefined && (stopReasonMissing || rawStopReason === null) ? 1 : 0;
      const now = Date.now();
      const res = stmtRecordResponse.run(
        rawStopReason,
        missingFlag,
        JSON.stringify(payload),
        errorCode ? String(errorCode) : null,
        monoNowNs(),
        now,
        row.operation_id,
        String(engineGeneration || ''),
        wireId,
      );
      const applied = Number(res.changes) === 1;
      if (applied) {
        stmtBumpSessionEpoch.run(row.source_session_id, now);
        if (!stmtFindClaimByOp.get(row.operation_id)) {
          stmtTaintOtherActiveTextClaim.run(now, row.source_session_id, row.operation_id);
        }
      }
      return { applied, operation: formatOperationRow(stmtGetOp.get(row.operation_id)) };
    });
  }

  function recordOversizedResponse({ operationId = null, engineGeneration, wireId, maxLineBytes }) {
    return runInTx(() => {
      const row = resolveTargetForResponse(operationId, engineGeneration, wireId);
      if (!row) return { applied: false, operation: null };
      const errPayload = {
        error: {
          code: -32000,
          message: `Engine response exceeded broker maximum frame size (${maxLineBytes} bytes).`,
          data: { code: 'RESPONSE_TOO_LARGE', maxLineBytes },
        },
      };
      const now = Date.now();
      const res = stmtRecordOversized.run(
        JSON.stringify(errPayload),
        monoNowNs(),
        now,
        row.operation_id,
        String(engineGeneration || ''),
        wireId,
      );
      const applied = Number(res.changes) === 1;
      if (applied) {
        stmtBumpSessionEpoch.run(row.source_session_id, now);
        if (!stmtFindClaimByOp.get(row.operation_id)) {
          stmtTaintOtherActiveTextClaim.run(now, row.source_session_id, row.operation_id);
        }
      }
      return { applied, operation: formatOperationRow(stmtGetOp.get(row.operation_id)) };
    });
  }

  function markWrittenToHost(operationId) {
    if (!operationId) return;
    stmtMarkWrittenToHost.run(Date.now(), operationId);
  }

  function recordEngineExit({ engineKey, engineGeneration, pid = null, startedAt = null, code = null, signal = null }) {
    if (!engineGeneration) return null;
    return runInTx(() => {
      const now = Date.now();
      const mono = monoNowNs();
      stmtInsertExit.run(
        String(engineGeneration),
        String(engineKey || 'antigravity'),
        typeof pid === 'number' ? pid : null,
        typeof startedAt === 'number' ? startedAt : null,
        now,
        mono,
        typeof code === 'number' ? code : null,
        signal ? String(signal) : null,
      );
      stmtStampExitedOps.run(mono, now, String(engineGeneration));
      return { engineGeneration, exitedAt: now, exitedMonoNs: mono };
    });
  }

  function claimEvidence({ operationId, sourceSessionId, nativeEventId, evidenceSource, evidence, requireTextClaimEligible = false }) {
    if (!operationId || !sourceSessionId || !nativeEventId) {
      throw new Error('operationId, sourceSessionId, and nativeEventId are required');
    }
    return runInTx(() => {
      const opRow = stmtGetOp.get(operationId);
      if (!opRow) return { claimed: false, reason: 'operation_not_found' };
      // Re-verify text-claim eligibility, continuity integrity, AND absence of unclaimed settled same-text predecessors
      // INSIDE the atomic claim transaction so out-of-tx probes can never claim a delayed neighbor or replaced file!
      if (requireTextClaimEligible) {
        if (!opRow.text_claim_eligible) {
          return { claimed: false, reason: 'tainted_before_claim_tx', operation: formatOperationRow(opRow) };
        }
        const latestEv = parseJsonSafe(opRow.evidence_json, null);
        if (latestEv && (latestEv.continuityBroken === true || latestEv.rotated === true)) {
          return { claimed: false, reason: 'continuity_broken_before_claim_tx', operation: formatOperationRow(opRow) };
        }
        const priorUnclaimed = Number(
          stmtCountPriorUnclaimedSameText.get(opRow.source_session_id, operationId, opRow.normalized_text ?? '')?.cnt ?? 0,
        );
        if (priorUnclaimed > 0) {
          return { claimed: false, reason: 'prior_unclaimed_same_text_settled', operation: formatOperationRow(opRow) };
        }
      }
      const existingByEvent = stmtFindClaimByEvent.get(sourceSessionId, nativeEventId);
      if (existingByEvent) {
        if (existingByEvent.operation_id === operationId) {
          return { claimed: true, alreadyOwned: true, operation: formatOperationRow(stmtGetOp.get(operationId)) };
        }
        return { claimed: false, conflictOwner: existingByEvent.operation_id };
      }
      const existingByOp = stmtFindClaimByOp.get(operationId);
      if (existingByOp) {
        return { claimed: false, alreadyClaimedEventId: existingByOp.native_event_id };
      }
      const now = Date.now();
      stmtInsertClaim.run(sourceSessionId, nativeEventId, operationId, now);
      stmtAttachEvidenceConfirmed.run(
        String(evidenceSource || 'native_history'),
        JSON.stringify({ nativeEventId, ...(evidence && typeof evidence === 'object' ? evidence : {}) }),
        now,
        operationId,
      );
      return { claimed: true, alreadyOwned: false, operation: formatOperationRow(stmtGetOp.get(operationId)) };
    });
  }

  function getClaimedEventIds(sourceSessionId) {
    const rows = stmtListClaimsBySession.all(String(sourceSessionId || ''));
    const set = new Set();
    for (const r of rows) set.add(r.native_event_id);
    return set;
  }

  function getUnresolvedCount(sourceSessionId) {
    return Number(stmtCountUnresolved.get(String(sourceSessionId || ''))?.cnt ?? 0);
  }

  function getOperation(operationId) {
    return formatOperationRow(stmtGetOp.get(operationId));
  }

  function findByGenerationWire(engineGeneration, wireId) {
    return formatOperationRow(stmtFindByGenWire.get(String(engineGeneration), wireId));
  }

  function getEngineExit(engineGeneration) {
    const row = stmtGetExit.get(String(engineGeneration || ''));
    if (!row) return null;
    return {
      engineGeneration: row.engine_generation,
      engineKey: row.engine_key,
      pid: row.pid ?? null,
      startedAt: row.started_at ?? null,
      exitedAt: row.exited_at,
      exitedMonoNs: row.exited_mono_ns,
      code: row.code ?? null,
      signal: row.signal ?? null,
    };
  }

  function listOperationsBySession(sourceSessionId) {
    return stmtListBySession.all(String(sourceSessionId || '')).map(formatOperationRow);
  }

  /**
   * Deterministic recovery evaluation.
   */
  function recoverOperation({
    operationId,
    engineAlive = false,
    currentEngineGeneration = null,
    wireInFlight = false,
    pendingResponse = null,
    probeEvidence = null,
    preProbeSnapshot = null,
  }) {
    const op = getOperation(operationId);
    if (!op) {
      return { verdict: 'unknown_operation', canAutoDispatch: false, persisted: false, evidenceSource: null, operation: null };
    }

    const buildAuthoritativeRecoveryResult = (row) => {
      if (!row) return null;
      if (row.state === 'settled') {
        return {
          verdict: 'settled',
          persisted: true,
          canAutoDispatch: false,
          stopReason: row.stopReason,
          stopReasonMissing: row.stopReasonMissing,
          result: row.result?.result,
          error: row.result?.error,
          evidenceSource: 'broker_response',
          operation: row,
        };
      }
      if (row.state === 'settled_oversized') {
        return {
          verdict: 'settled_oversized',
          persisted: true,
          canAutoDispatch: false,
          stopReason: null,
          stopReasonMissing: true,
          error: row.result?.error,
          errorCode: 'RESPONSE_TOO_LARGE',
          evidenceSource: 'broker_response_oversized',
          operation: row,
        };
      }
      if (row.state === 'confirmed_received') {
        const claimedRow = db.prepare('SELECT native_event_id FROM claimed_evidence WHERE operation_id = ? LIMIT 1').get(row.operationId);
        const nativeEventId = row.evidence?.nativeEventId ?? claimedRow?.native_event_id ?? null;
        return {
          verdict: 'confirmed_received',
          persisted: true,
          canAutoDispatch: false,
          evidenceSource: row.evidenceSource || 'native_history',
          evidence: row.evidence,
          nativeEventId,
          operation: row,
        };
      }
      if ((row.state === 'prepared' || row.state === 'confirmed_not_sent') && row.schemaOriginVersion >= RECEIPTS_SCHEMA_VERSION) {
        return {
          verdict: 'confirmed_not_sent',
          persisted: true,
          canAutoDispatch: true,
          evidenceSource: row.evidenceSource || 'broker_pre_write',
          operation: row,
        };
      }
      return null;
    };

    const existingSettled = op.state === 'settled' || op.state === 'settled_oversized'
      ? buildAuthoritativeRecoveryResult(op)
      : null;
    if (existingSettled) return existingSettled;

    // Honest durability distinction: response arrived in this live Broker process, but SQLite
    // persistence has NOT succeeded yet (`persisted: false` — cannot promise cross-crash replay!).
    if (pendingResponse) {
      return {
        verdict: pendingResponse.oversized ? 'settled_oversized_unpersisted' : 'settled_unpersisted',
        persisted: false,
        canAutoDispatch: false,
        stopReason: pendingResponse.stopReason ?? null,
        stopReasonMissing: Boolean(pendingResponse.stopReasonMissing),
        result: pendingResponse.result,
        error: pendingResponse.error,
        errorCode: pendingResponse.errorCode ?? null,
        evidenceSource: pendingResponse.oversized ? 'broker_memory_oversized_persist_failed' : 'broker_memory_persist_failed',
        operation: op,
      };
    }

    if ((op.state === 'prepared' || op.state === 'confirmed_not_sent') && op.schemaOriginVersion >= RECEIPTS_SCHEMA_VERSION) {
      return {
        verdict: 'confirmed_not_sent',
        persisted: true,
        canAutoDispatch: true,
        evidenceSource: op.evidenceSource || 'broker_pre_write',
        operation: op,
      };
    }

    if (op.state === 'confirmed_received') {
      return buildAuthoritativeRecoveryResult(op);
    }

    const exitRow = getEngineExit(op.engineGeneration);
    const sameGenerationAlive = Boolean(
      engineAlive
      && currentEngineGeneration
      && currentEngineGeneration === op.engineGeneration
      && !exitRow,
    );
    const unresolvedCount = preProbeSnapshot && Number.isInteger(preProbeSnapshot.unresolvedCount)
      ? preProbeSnapshot.unresolvedCount
      : getUnresolvedCount(op.sourceSessionId);

    // P0 (Round 14/16): Capture pre-probe baseline (`preProbeSeq`, `preProbeObserved`, `preProbeMaxSize`)
    // BEFORE reading the transcript file:
    // - If a slower concurrent probe sees `size < preProbeMaxSize` (e.g. 0 < 100) OR `ENOENT` when
    //   `preProbeObserved === true`, continuity loss is STILL proven even under `staleProbe`!
    // - Meanwhile, an out-of-order normal append (e.g. 0->100 arriving after 0->120) has `100 >= preProbeMaxSize(0)`
    //   and is NEVER falsely flagged as truncation!
    const preProbeEv = op.evidence && typeof op.evidence === 'object' ? op.evidence : null;
    const preProbeSeq = preProbeSnapshot && Number.isInteger(preProbeSnapshot.probeSeq)
      ? preProbeSnapshot.probeSeq
      : (Number.isInteger(preProbeEv?.probeSeq) ? preProbeEv.probeSeq : 0);
    const preProbeAttempt = preProbeSnapshot && Number.isInteger(preProbeSnapshot.attempt)
      ? preProbeSnapshot.attempt
      : (Number.isInteger(op.attempt) ? op.attempt : 0);
    const preProbeObserved = preProbeSnapshot && typeof preProbeSnapshot.observed === 'boolean'
      ? preProbeSnapshot.observed
      : Boolean(
        preProbeEv
        && (
          preProbeEv.observedPostDispatchFile === true
          || preProbeEv.hasPartialTail === true
          || preProbeEv.observedFileIdentity
        ),
      );
    const preProbeMaxSize = preProbeSnapshot && Number.isFinite(preProbeSnapshot.maxSize)
      ? Number(preProbeSnapshot.maxSize)
      : (Number.isFinite(preProbeEv?.maxObservedFileSize)
        ? Number(preProbeEv.maxObservedFileSize)
        : (Number.isFinite(preProbeEv?.observedFileIdentity?.size) ? Number(preProbeEv.observedFileIdentity.size) : 0));

    const extractObservedAnchors = (ev) => {
      const out = [];
      const seenLen = new Set();
      const raw = Array.isArray(ev?.observedAnchors)
        ? ev.observedAnchors
        : (ev?.observedFileIdentity && typeof ev.observedFileIdentity === 'object' ? [ev.observedFileIdentity] : []);
      for (const a of raw) {
        if (
          a
          && typeof a === 'object'
          && a.dev !== null && a.dev !== undefined
          && a.ino !== null && a.ino !== undefined
          && Number.isInteger(a.prefixLength)
          && a.prefixLength > 0
          && typeof a.prefixSha256 === 'string'
          && a.prefixSha256
        ) {
          if (!seenLen.has(a.prefixLength)) {
            seenLen.add(a.prefixLength);
            out.push({
              dev: String(a.dev),
              ino: String(a.ino),
              prefixLength: a.prefixLength,
              prefixSha256: a.prefixSha256,
            });
          }
        }
      }
      out.sort((a, b) => a.prefixLength - b.prefixLength);
      return out;
    };

    const preProbeAnchors = extractObservedAnchors(preProbeEv);
    const otherOpHadTranscript = isLegacyExistsFalseMissingHistory(op);
    const probeClaimedIds = getClaimedEventIds(op.sourceSessionId);
    const probeClaimedDigest = preProbeSnapshot && typeof preProbeSnapshot.claimedEventIdsDigest === 'string'
      ? preProbeSnapshot.claimedEventIdsDigest
      : [...probeClaimedIds].sort().join('\0');
    let probe = { kind: 'none' };
    if (typeof probeEvidence === 'function') {
      const baseWm = op.watermark && typeof op.watermark === 'object' ? { ...op.watermark } : {};
      if (otherOpHadTranscript) {
        baseWm.captureIncomplete = true;
        baseWm.transientMissingOnExistingSession = true;
      }
      if (preProbeAnchors.length > 0) {
        baseWm.observedAnchor = preProbeAnchors[preProbeAnchors.length - 1];
        baseWm.observedAnchors = preProbeAnchors;
      }
      const effectiveOp = (preProbeAnchors.length > 0 || otherOpHadTranscript)
        ? { ...op, watermark: baseWm }
        : op;
      probe = probeEvidence(effectiveOp, probeClaimedIds, { unresolvedCount }) || { kind: 'none' };
    }
    // P0 #1 & P0 #2 (Round 32/33/34): Run `otherOpHadTranscript` AND unprobed legacy `exists:false`
    // guards OUTSIDE `typeof probeEvidence === 'function'` so even when `transcriptPath` is missing
    // (`probeEvidence === null`) OR a pre-computed Worker returned text-only `matched`, recovery fails
    // closed (`read_error`, `rotated: true`) and NEVER fabricates clean `none`!
    const unprobedLegacyExistsFalse = Boolean(
      typeof probeEvidence !== 'function'
      && op.watermark
      && typeof op.watermark === 'object'
      && op.watermark.exists === false
      && op.watermark.watermarkVersion !== 2,
    );
    if (otherOpHadTranscript || unprobedLegacyExistsFalse) {
      if (probe.kind === 'none') {
        probe = (probe.reason === 'transcript_missing' || typeof probeEvidence !== 'function')
          ? {
            kind: 'read_error',
            reason: unprobedLegacyExistsFalse ? 'transcript_path_missing_for_legacy_op' : 'transcript_vanished_after_dispatch',
            rotated: true,
            hasPartialTail: false,
            systemMessages: [],
          }
          : { ...probe, rotated: true };
      } else if (probe.kind === 'matched' && probe.matchMode !== 'explicit_operation_id') {
        probe = {
          kind: 'read_error',
          reason: 'post_dispatch_continuity_broken_text_untrusted',
          rotated: true,
          hasPartialTail: Boolean(probe.hasPartialTail),
          systemMessages: Array.isArray(probe.systemMessages) ? probe.systemMessages : [],
        };
      } else if (probe.kind !== 'matched') {
        probe = { ...probe, rotated: true };
      }
    }
    const fileWasPresentThisProbe = Boolean(
      probe.fileStat
      || probe.fileExisted === true
      || (
        probe.reason !== 'transcript_missing'
        && probe.reason !== 'no_transcript_path'
        && (
          probe.kind !== 'read_error'
          || probe.reason === 'corrupt_jsonl_record'
          || probe.reason === 'transcript_mutated_during_read'
          || probe.reason === 'transcript_truncated_during_read'
          || probe.reason === 'transcript_too_large_for_sync_scan'
        )
        && typeof probeEvidence === 'function'
      ),
    );
    const probeFileStat = probe.fileStat && typeof probe.fileStat === 'object'
      ? {
        dev: String(probe.fileStat.dev),
        ino: String(probe.fileStat.ino),
        size: Number(probe.fileStat.size ?? 0),
        ...(typeof probe.fileStat.mtimeNs === 'string' ? { mtimeNs: probe.fileStat.mtimeNs } : {}),
        ...(typeof probe.fileStat.ctimeNs === 'string' ? { ctimeNs: probe.fileStat.ctimeNs } : {}),
        ...(Number.isInteger(probe.fileStat.prefixLength) ? { prefixLength: probe.fileStat.prefixLength } : {}),
        ...(typeof probe.fileStat.prefixSha256 === 'string' ? { prefixSha256: probe.fileStat.prefixSha256 } : {}),
        ...(typeof probe.fileStat.observedAnchorMatched === 'boolean' ? { observedAnchorMatched: probe.fileStat.observedAnchorMatched } : {}),
      }
      : null;

    // P0 #1, P0 #2, P1 #1, P1 #2 (Round 14): SINGLE atomic SQLite transaction covering:
    //   1. Authoritative positive-receipt short-circuit (`settled` / `settled_oversized` / `confirmed_received`)
    //      across ALL return branches (`matched`, `in_flight`, `exitRow`, `broker_tracking_lost`);
    //   2. Pre-probe `probeSeq` CAS so stale concurrent reads never clobber newer evidence or trigger false truncation;
    //   3. Strict `priorObserved` (only true when a file was actually observed, never `EACCES`);
    //   4. Atomic match + `claimed_evidence` + `stmtAttachEvidenceConfirmed` inside THIS SAME TX (zero window where
    //      `probeKind: 'matched'` is committed unclaimed!);
    //   5. Atomic `stmtMarkExitedUnverified` / non-terminal evidence persistence inside THIS SAME TX!
    const txOutcome = runInTx(() => {
      const curRow = stmtGetOp.get(op.operationId);
      const formattedCur = formatOperationRow(curRow);
      const authNow = buildAuthoritativeRecoveryResult(formattedCur);
      if (authNow) return { authoritative: authNow };
      // P1 (Round 17): Reject delayed probes from an earlier attempt (e.g. Attempt #1 finishing after
      // pre-admission rejection + Attempt #2 claim reset `evidence_json = NULL`) without writing a single byte!
      if (curRow && Number.isInteger(curRow.attempt) && curRow.attempt !== preProbeAttempt) {
        return {
          mode: 'stale_attempt',
          operation: formattedCur,
        };
      }

      const latestEv = parseJsonSafe(curRow?.evidence_json, {}) || {};
      const latestProbeSeq = Number.isInteger(latestEv.probeSeq) ? latestEv.probeSeq : 0;
      const hasProbeFn = typeof probeEvidence === 'function';
      const staleProbe = hasProbeFn && latestProbeSeq !== preProbeSeq;

      // P1 #1 (Round 14): Only genuine file observation counts as `priorObserved` — NEVER `EACCES`!
      const priorObserved = Boolean(
        latestEv.observedPostDispatchFile === true
        || latestEv.hasPartialTail === true
        || latestEv.observedFileIdentity,
      );
      const priorIdentity = latestEv.observedFileIdentity && typeof latestEv.observedFileIdentity === 'object'
        ? latestEv.observedFileIdentity
        : null;
      const priorAnchors = extractObservedAnchors(latestEv);
      const priorMaxSize = Number.isFinite(latestEv.maxObservedFileSize)
        ? Number(latestEv.maxObservedFileSize)
        : (Number.isFinite(priorIdentity?.size) ? Number(priorIdentity.size) : 0);
      const priorContinuityBroken = Boolean(latestEv.continuityBroken === true || latestEv.rotated === true);

      // P0 (Round 16): Compare against `preProbeObserved` / `preProbeMaxSize` when `staleProbe` is true
      // (so real truncation `0 < 100` or vanishing after `preProbeObserved === true` ALWAYS fails closed,
      // while normal out-of-order append `100 >= 0` arriving after `120` NEVER false-triggers truncation!).
      const effectiveObservedForCheck = staleProbe ? preProbeObserved : priorObserved;
      const effectiveMaxSizeForCheck = staleProbe ? preProbeMaxSize : priorMaxSize;
      const vanishedNow = Boolean(
        hasProbeFn
        && probe.kind === 'none'
        && probe.reason === 'transcript_missing'
        && effectiveObservedForCheck,
      );
      const incomingAnchor = (
        probeFileStat
        && Number.isInteger(probeFileStat.prefixLength)
        && probeFileStat.prefixLength > 0
        && typeof probeFileStat.prefixSha256 === 'string'
        && probeFileStat.prefixSha256
      )
        ? {
          dev: String(probeFileStat.dev),
          ino: String(probeFileStat.ino),
          prefixLength: probeFileStat.prefixLength,
          prefixSha256: probeFileStat.prefixSha256,
        }
        : null;
      const sameLengthAnchorConflict = Boolean(
        incomingAnchor
        && priorAnchors.some((a) => a.prefixLength === incomingAnchor.prefixLength && a.prefixSha256 !== incomingAnchor.prefixSha256),
      );
      const anchorIdentityMismatch = Boolean(
        probeFileStat
        && priorAnchors.some((a) => String(probeFileStat.ino) !== String(a.ino) || String(probeFileStat.dev) !== String(a.dev)),
      );
      const anchorFailedNow = Boolean(
        hasProbeFn
        && probeFileStat
        && (
          probeFileStat.observedAnchorMatched === false
          || sameLengthAnchorConflict
          || anchorIdentityMismatch
          // P0 #2 (Round 18): After an ambiguous concurrent zero/ENOENT vs >0 race, clearing requires
          // positive content-anchor proof (`observedAnchorMatched === true`) — same-size regrowth alone cannot clear!
          || (
            !staleProbe
            && latestEv.ambiguousObservedZero === true
            && probeFileStat.size > 0
            && probeFileStat.observedAnchorMatched !== true
          )
        ),
      );
      const replacedOrTruncatedNow = Boolean(
        anchorFailedNow
        || (
          hasProbeFn
          && priorIdentity
          && probeFileStat
          && (
            String(probeFileStat.ino) !== String(priorIdentity.ino)
            || String(probeFileStat.dev) !== String(priorIdentity.dev)
            || probeFileStat.size < effectiveMaxSizeForCheck
          )
        ),
      );
      // P0 #1 (Round 18): Symmetric concurrent-order guard — ANY `staleProbe` (regardless of whether A or B
      // committed first, e.g. B commits ENOENT/0 before A commits 120 OR A commits 120 before B commits ENOENT/0)
      // escalates transiently to `incomplete` (`concurrent_probe_order_ambiguous`) and NEVER authorizes `none`
      // or text-only `confirmed_received` until a fresh sequential re-probe runs!
      const ambiguousConcurrentOrder = Boolean(
        staleProbe
        && hasProbeFn
        && !vanishedNow
        && !replacedOrTruncatedNow,
      );
      const sawZeroOrMissingVsPositive = Boolean(
        ambiguousConcurrentOrder
        && (
          ((probe.kind === 'none' && probe.reason === 'transcript_missing') && priorMaxSize > 0)
          || (probeFileStat && probeFileStat.size === 0 && priorMaxSize > 0)
          || (probeFileStat && probeFileStat.size > 0 && (latestEv.reason === 'transcript_missing' || (priorIdentity && priorMaxSize === 0)))
        ),
      );
      const continuityBrokenNow = Boolean(
        priorContinuityBroken
        || probe.rotated === true
        || vanishedNow
        || replacedOrTruncatedNow,
      );

      let localProbe = probe;
      if (vanishedNow) {
        localProbe = {
          kind: 'read_error',
          reason: 'post_dispatch_transcript_vanished',
          rotated: true,
          hasPartialTail: false,
          systemMessages: [],
        };
      } else if (continuityBrokenNow) {
        if (localProbe.kind === 'matched' && localProbe.matchMode !== 'explicit_operation_id') {
          localProbe = {
            kind: 'read_error',
            reason: 'post_dispatch_continuity_broken_text_untrusted',
            rotated: true,
            hasPartialTail: Boolean(localProbe.hasPartialTail),
            systemMessages: Array.isArray(localProbe.systemMessages) ? localProbe.systemMessages : [],
          };
        } else if (localProbe.kind === 'none') {
          localProbe = {
            kind: 'read_error',
            reason: replacedOrTruncatedNow ? 'post_dispatch_transcript_replaced' : 'post_dispatch_continuity_broken',
            rotated: true,
            hasPartialTail: Boolean(localProbe.hasPartialTail),
            systemMessages: Array.isArray(localProbe.systemMessages) ? localProbe.systemMessages : [],
          };
        } else {
          localProbe = { ...localProbe, rotated: true };
        }
      }

      // P0 #2 (Round 14): Atomic match -> claim inside THIS SAME TX (never leaves unclaimed `probeKind: 'matched'`!).
      if (localProbe.kind === 'matched' && localProbe.nativeEventId && curRow) {
        const requireText = localProbe.matchMode === 'text';
        let claimBlockedReason = null;
        if (requireText) {
          if (!curRow.text_claim_eligible || otherOpHadTranscript) {
            claimBlockedReason = 'tainted_before_claim_tx';
          } else if (continuityBrokenNow) {
            claimBlockedReason = 'continuity_broken_before_claim_tx';
          } else if (staleProbe || ambiguousConcurrentOrder) {
            // P0 #3 (Round 18): Stale/ambiguous concurrent probe MUST NOT bypass re-probe with a text-only claim!
            claimBlockedReason = 'concurrent_probe_order_ambiguous';
          } else {
            const priorUnclaimed = Number(
              stmtCountPriorUnclaimedSameText.get(curRow.source_session_id, op.operationId, curRow.normalized_text ?? '')?.cnt ?? 0,
            );
            if (priorUnclaimed > 0) {
              claimBlockedReason = 'prior_unclaimed_same_text_settled';
            }
          }
        }
        if (!claimBlockedReason) {
          const existingByEvent = stmtFindClaimByEvent.get(op.sourceSessionId, localProbe.nativeEventId);
          if (existingByEvent && existingByEvent.operation_id !== op.operationId) {
            claimBlockedReason = `event_already_claimed_by:${existingByEvent.operation_id}`;
          } else {
            const existingByOp = stmtFindClaimByOp.get(op.operationId);
            if (existingByOp && existingByOp.native_event_id !== localProbe.nativeEventId) {
              claimBlockedReason = `event_already_claimed_by:self`;
            } else {
              const now = Date.now();
              if (!existingByEvent) {
                stmtInsertClaim.run(op.sourceSessionId, localProbe.nativeEventId, op.operationId, now);
              }
              stmtAttachEvidenceConfirmed.run(
                String(localProbe.evidenceSource || 'native_transcript'),
                JSON.stringify({
                  nativeEventId: localProbe.nativeEventId,
                  ...(localProbe.evidence && typeof localProbe.evidence === 'object' ? localProbe.evidence : {}),
                }),
                now,
                op.operationId,
              );
              const afterClaim = formatOperationRow(stmtGetOp.get(op.operationId));
              const authAfterClaim = buildAuthoritativeRecoveryResult(afterClaim);
              if (authAfterClaim) return { authoritative: authAfterClaim };
            }
          }
        }
        if (claimBlockedReason === 'continuity_broken_before_claim_tx') {
          localProbe = {
            kind: 'read_error',
            rotated: true,
            hasPartialTail: Boolean(localProbe.hasPartialTail),
            reason: 'continuity_broken_before_claim_tx',
          };
        } else if (claimBlockedReason === 'concurrent_probe_order_ambiguous') {
          localProbe = {
            kind: 'incomplete',
            rotated: false,
            hasPartialTail: true,
            reason: 'concurrent_probe_order_ambiguous',
          };
        } else if (claimBlockedReason) {
          const taintReasons = new Set(['tainted_before_claim_tx', 'prior_unclaimed_same_text_settled']);
          localProbe = {
            kind: taintReasons.has(claimBlockedReason) ? 'ambiguous_overlapping_window' : 'none',
            hasPartialTail: Boolean(localProbe.hasPartialTail),
            reason: claimBlockedReason,
          };
        }
      }

      const nextObserved = Boolean(priorObserved || fileWasPresentThisProbe);
      // P0 #2 (Round 21): Full prefix-chain cryptographic anchor set (`observedAnchors`):
      // - On a fresh sequential probe (`!staleProbe`) where ALL `priorAnchors` were verified
      //   (`priorAnchors.length === 0 || probeFileStat.observedAnchorMatched === true`), collapse
      //   `observedAnchors` to `[incomingAnchor]` (single strongest anchor covering `0..size`).
      // - On a concurrent `staleProbe`, NEVER drop any unverified anchor in `priorAnchors`! Instead,
      //   union `incomingAnchor` with `priorAnchors` (sorted ascending by `prefixLength`), so EVERY
      //   observed size up to `nextMaxSize` is cryptographically anchored AND the next sequential
      //   re-probe MUST verify ALL of them! This mathematically prevents:
      //   (a) a stale probe verified only at 64B from overwriting a 120B anchor with tampered 65..120B;
      //   (b) a concurrent empty-baseline 64B + 184B race from leaving `maxObservedFileSize = 184`
      //       unanchored beyond 64B!
      const nextAnchors = (() => {
        if (continuityBrokenNow || !incomingAnchor) return priorAnchors;
        if (!staleProbe && (priorAnchors.length === 0 || probeFileStat.observedAnchorMatched === true)) {
          return [incomingAnchor];
        }
        const byLen = new Map();
        for (const a of priorAnchors) byLen.set(a.prefixLength, a);
        if (!byLen.has(incomingAnchor.prefixLength)) {
          byLen.set(incomingAnchor.prefixLength, incomingAnchor);
        }
        return [...byLen.values()].sort((a, b) => a.prefixLength - b.prefixLength);
      })();
      const nextMaxSize = Math.max(
        priorMaxSize,
        probeFileStat ? probeFileStat.size : 0,
        nextAnchors.length > 0 ? nextAnchors[nextAnchors.length - 1].prefixLength : 0,
      );
      const nextIdentity = (() => {
        if (nextAnchors.length > 0) {
          const maxA = nextAnchors[nextAnchors.length - 1];
          const finalSize = Math.max(nextMaxSize, maxA.prefixLength);
          const sameStat = probeFileStat
            && String(probeFileStat.dev) === String(maxA.dev)
            && String(probeFileStat.ino) === String(maxA.ino)
            && probeFileStat.size === finalSize;
          const preservedMtimeNs = sameStat && typeof probeFileStat.mtimeNs === 'string'
            ? probeFileStat.mtimeNs
            : (priorIdentity && String(priorIdentity.ino) === String(maxA.ino) && priorIdentity.size === finalSize && typeof priorIdentity.mtimeNs === 'string' ? priorIdentity.mtimeNs : undefined);
          const preservedCtimeNs = sameStat && typeof probeFileStat.ctimeNs === 'string'
            ? probeFileStat.ctimeNs
            : (priorIdentity && String(priorIdentity.ino) === String(maxA.ino) && priorIdentity.size === finalSize && typeof priorIdentity.ctimeNs === 'string' ? priorIdentity.ctimeNs : undefined);
          return {
            dev: maxA.dev,
            ino: maxA.ino,
            size: finalSize,
            ...(preservedMtimeNs ? { mtimeNs: preservedMtimeNs } : {}),
            ...(preservedCtimeNs ? { ctimeNs: preservedCtimeNs } : {}),
            prefixLength: maxA.prefixLength,
            prefixSha256: maxA.prefixSha256,
          };
        }
        return priorIdentity || probeFileStat;
      })();
      const nextContinuityBroken = Boolean(priorContinuityBroken || continuityBrokenNow || localProbe.rotated === true);
      const nextAmbiguousObservedZero = !staleProbe && probeFileStat?.observedAnchorMatched === true
        ? false
        : Boolean(latestEv.ambiguousObservedZero === true || sawZeroOrMissingVsPositive);

      // P0 (Round 15): Fail-closed lattice merge when `staleProbe` (two concurrent probes started from the same `probeSeq`):
      // - If A committed `none` and B read `EACCES` (`read_error`) or `hasPartialTail: true` (`incomplete`),
      //   B MUST escalate & persist `read_error` / `incomplete` so `resend_copy` is BLOCKED until a fresh clean probe!
      // - Conversely, if B committed `EACCES`/`hasPartialTail` and A arrives later with stale `none`,
      //   A preserves B's `read_error`/`incomplete`!
      let chosenProbeKind;
      let chosenHasPartialTail;
      let chosenReason;
      let staleEscalated = false;
      if (staleProbe) {
        const mergedReadErr = latestEv.probeKind === 'read_error' || localProbe.kind === 'read_error';
        const mergedIncomplete = !mergedReadErr && (
          ambiguousConcurrentOrder
          || latestEv.probeKind === 'incomplete'
          || Boolean(latestEv.hasPartialTail)
          || localProbe.kind === 'incomplete'
          || Boolean(localProbe.hasPartialTail)
        );
        if (mergedReadErr) {
          chosenProbeKind = 'read_error';
          chosenHasPartialTail = Boolean(latestEv.hasPartialTail) || Boolean(localProbe.hasPartialTail);
          chosenReason = localProbe.kind === 'read_error'
            ? (localProbe.reason || 'read_error')
            : (latestEv.reason || 'read_error');
          staleEscalated = latestEv.probeKind !== 'read_error';
        } else if (mergedIncomplete) {
          chosenProbeKind = 'incomplete';
          chosenHasPartialTail = true;
          chosenReason = ambiguousConcurrentOrder
            ? 'concurrent_probe_order_ambiguous'
            : ((localProbe.kind === 'incomplete' || Boolean(localProbe.hasPartialTail))
              ? (localProbe.reason || 'trailing_partial_jsonl_line')
              : (latestEv.reason || 'trailing_partial_jsonl_line'));
          staleEscalated = !(latestEv.probeKind === 'incomplete' || latestEv.hasPartialTail === true);
        } else {
          chosenProbeKind = typeof latestEv.probeKind === 'string' ? latestEv.probeKind : localProbe.kind;
          chosenHasPartialTail = Boolean(latestEv.hasPartialTail);
          chosenReason = latestEv.reason ?? null;
        }
      } else {
        chosenProbeKind = localProbe.kind;
        chosenHasPartialTail = Boolean(localProbe.hasPartialTail);
        chosenReason = localProbe.reason || null;
      }
      const effectiveProbeKind = nextContinuityBroken && chosenProbeKind === 'none' ? 'read_error' : chosenProbeKind;
      const effectiveReason = nextContinuityBroken && chosenProbeKind === 'none'
        ? (replacedOrTruncatedNow ? 'post_dispatch_transcript_replaced' : 'post_dispatch_continuity_broken')
        : chosenReason;
      const anchorsChanged = nextAnchors.length !== priorAnchors.length
        || nextAnchors.some((a, i) => a.prefixLength !== priorAnchors[i]?.prefixLength || a.prefixSha256 !== priorAnchors[i]?.prefixSha256);
      const nextProbeSeq = hasProbeFn && (
        !staleProbe
        || staleEscalated
        || anchorsChanged
        || (nextContinuityBroken && !priorContinuityBroken)
        || (nextAmbiguousObservedZero && latestEv.ambiguousObservedZero !== true)
      )
        ? latestProbeSeq + 1
        : latestProbeSeq;

      const isLegacyV1 = curRow && (
        curRow.state === 'legacy_unverified'
        || ((curRow.state === 'confirmed_not_sent' || curRow.state === 'prepared') && curRow.schema_origin_version < RECEIPTS_SCHEMA_VERSION)
      );
      const canUpdateNonTerminal = curRow && (
        curRow.state === 'writing' || curRow.state === 'in_flight' || curRow.state === 'engine_exited_unverified'
      );

      const persistedClaimedDigest = staleProbe && !staleEscalated && typeof latestEv.claimedEventIdsDigest === 'string'
        ? latestEv.claimedEventIdsDigest
        : probeClaimedDigest;
      const persistedUnresolvedCount = staleProbe && !staleEscalated && Number.isInteger(latestEv.unresolvedCount)
        ? latestEv.unresolvedCount
        : unresolvedCount;

      if (curRow && canUpdateNonTerminal && !isLegacyV1 && !(sameGenerationAlive && wireInFlight) && exitRow) {
        const unverifiedSource = effectiveProbeKind === 'none' ? 'none_after_exit' : `unverified_after_exit:${effectiveProbeKind}`;
        stmtMarkExitedUnverified.run(
          unverifiedSource,
          JSON.stringify({
            ...(nextProbeSeq > 0 ? { probeSeq: nextProbeSeq } : {}),
            probeKind: effectiveProbeKind,
            hasPartialTail: chosenHasPartialTail,
            rotated: nextContinuityBroken,
            continuityBroken: nextContinuityBroken,
            observedPostDispatchFile: nextObserved,
            ...(nextIdentity ? { observedFileIdentity: nextIdentity } : {}),
            ...(nextAnchors.length > 0 ? { observedAnchors: nextAnchors } : {}),
            ...(nextMaxSize > 0 ? { maxObservedFileSize: nextMaxSize } : {}),
            ...(nextAmbiguousObservedZero ? { ambiguousObservedZero: true } : {}),
            claimedEventIdsDigest: persistedClaimedDigest,
            unresolvedCount: persistedUnresolvedCount,
            reason: effectiveReason,
            exit: exitRow,
          }),
          Date.now(),
          op.operationId,
        );
        const afterExit = formatOperationRow(stmtGetOp.get(op.operationId));
        const authAfterExit = buildAuthoritativeRecoveryResult(afterExit);
        if (authAfterExit) return { authoritative: authAfterExit };
        return {
          mode: 'exited',
          operation: afterExit,
          probeKind: effectiveProbeKind,
          hasPartialTail: chosenHasPartialTail,
          rotated: nextContinuityBroken,
          reason: effectiveReason,
          unverifiedSource,
        };
      }

      if (curRow && canUpdateNonTerminal && (hasProbeFn || nextContinuityBroken)) {
        const metadataChanged = !staleProbe
          || staleEscalated
          || (nextObserved && latestEv.observedPostDispatchFile !== true)
          || (!priorIdentity && Boolean(nextIdentity))
          || (!priorIdentity?.prefixSha256 && Boolean(nextIdentity?.prefixSha256))
          || ((nextIdentity?.prefixLength ?? 0) > (priorIdentity?.prefixLength ?? 0))
          || anchorsChanged
          || nextMaxSize > priorMaxSize
          || (nextAmbiguousObservedZero !== (latestEv.ambiguousObservedZero === true))
          || (nextContinuityBroken && latestEv.continuityBroken !== true);
        if (metadataChanged) {
          const mergedEv = {
            ...latestEv,
            ...(nextProbeSeq > 0 ? { probeSeq: nextProbeSeq } : {}),
            probeKind: effectiveProbeKind,
            hasPartialTail: chosenHasPartialTail,
            reason: effectiveReason,
            ...(nextObserved ? { observedPostDispatchFile: true } : {}),
            ...(nextIdentity ? { observedFileIdentity: nextIdentity } : {}),
            ...(nextAnchors.length > 0 ? { observedAnchors: nextAnchors } : {}),
            ...(nextMaxSize > 0 ? { maxObservedFileSize: nextMaxSize } : {}),
            ambiguousObservedZero: nextAmbiguousObservedZero,
            claimedEventIdsDigest: persistedClaimedDigest,
            unresolvedCount: persistedUnresolvedCount,
            ...(nextContinuityBroken ? { continuityBroken: true, rotated: true } : {}),
          };
          db.prepare('UPDATE operations SET evidence_json = ?, updated_at = ? WHERE operation_id = ?')
            .run(JSON.stringify(mergedEv), Date.now(), op.operationId);
        }
      }

      const finalRow = formatOperationRow(stmtGetOp.get(op.operationId)) || formattedCur || op;
      const authFinal = buildAuthoritativeRecoveryResult(finalRow);
      if (authFinal) return { authoritative: authFinal };

      return {
        mode: isLegacyV1 ? 'legacy' : (sameGenerationAlive && wireInFlight ? 'in_flight' : 'tracking_lost'),
        operation: finalRow,
        probeKind: effectiveProbeKind,
        hasPartialTail: chosenHasPartialTail,
        rotated: nextContinuityBroken,
        reason: effectiveReason,
      };
    });

    if (txOutcome.authoritative) {
      return txOutcome.authoritative;
    }

    if (txOutcome.mode === 'stale_attempt') {
      // P1 (Round 18/19/20): Derive top-level `verdict` & `sameGenerationAlive` strictly from Attempt #2's
      // persisted state: ONLY `in_flight` (post-`markInFlight`, no exit row) maps to `verdict: 'in_flight'`;
      // pre-write `writing` (0 stdin writes) NEVER reports `in_flight` or `sameGenerationAlive: true`!
      const curState = txOutcome.operation?.state;
      const curGen = txOutcome.operation?.engineGeneration ?? null;
      const curGenExit = curGen ? getEngineExit(curGen) : null;
      const attempt2GenKnownAlive = Boolean(
        engineAlive && currentEngineGeneration && curGen && currentEngineGeneration === curGen && !curGenExit,
      );
      const staleVerdict = curState === 'engine_exited_unverified'
        ? 'engine_exited_unverified'
        : (curState === 'legacy_unverified'
          ? 'legacy_unverified'
          : (curState === 'in_flight'
            ? (curGenExit ? 'engine_exited_unverified' : 'in_flight')
            : (curState === 'writing' && curGenExit ? 'engine_exited_unverified' : 'broker_tracking_lost')));
      return {
        verdict: staleVerdict,
        persisted: true,
        canAutoDispatch: false,
        sameGenerationAlive: staleVerdict === 'in_flight' && attempt2GenKnownAlive,
        probeKind: 'incomplete',
        hasPartialTail: true,
        rotated: false,
        reason: 'stale_attempt_probe_discarded',
        evidenceSource: 'stale_attempt_probe_discarded',
        operation: txOutcome.operation,
      };
    }

    if (txOutcome.mode === 'legacy') {
      return {
        verdict: 'legacy_unverified',
        persisted: true,
        canAutoDispatch: false,
        probeKind: txOutcome.probeKind,
        hasPartialTail: txOutcome.hasPartialTail,
        rotated: txOutcome.rotated,
        reason: 'legacy_v1_not_sent_untrusted',
        evidenceSource: txOutcome.operation?.evidenceSource || 'legacy_v1_untrusted_not_sent',
        userChoices: ['resend_copy', 'skip_and_continue'],
        message: '旧版本收据记录无法确认是否已写出到引擎；未自动重发',
        operation: txOutcome.operation,
      };
    }

    if (txOutcome.mode === 'in_flight') {
      return {
        verdict: 'in_flight',
        persisted: true,
        canAutoDispatch: false,
        displayStatus: '请求在途',
        sameGenerationAlive: true,
        wireInFlight: true,
        probeKind: txOutcome.probeKind,
        hasPartialTail: txOutcome.hasPartialTail,
        rotated: txOutcome.rotated,
        reason: txOutcome.reason,
        evidenceSource: 'broker_in_flight',
        operation: txOutcome.operation,
      };
    }

    if (txOutcome.mode === 'exited') {
      return {
        verdict: 'engine_exited_unverified',
        persisted: true,
        canAutoDispatch: false,
        sameGenerationAlive: false,
        probeKind: txOutcome.probeKind,
        hasPartialTail: txOutcome.hasPartialTail,
        rotated: txOutcome.rotated,
        reason: txOutcome.reason,
        evidenceSource: txOutcome.unverifiedSource,
        userChoices: ['resend_copy', 'skip_and_continue'],
        message: '引擎已退出，未留下可核验的投递记录；未自动重发',
        operation: txOutcome.operation,
      };
    }

    return {
      verdict: 'broker_tracking_lost',
      persisted: true,
      canAutoDispatch: false,
      sameGenerationAlive,
      wireInFlight: false,
      probeKind: txOutcome.probeKind,
      hasPartialTail: txOutcome.hasPartialTail,
      rotated: txOutcome.rotated,
      reason: txOutcome.reason || (sameGenerationAlive ? 'wire_not_in_flight' : 'broker_lost_process_tracking'),
      evidenceSource: 'broker_tracking_lost',
      userChoices: ['resend_copy', 'skip_and_continue'],
      message: 'Broker 失去该引擎请求的进程跟踪，且未找到可核验的投递记录；未自动重发',
      operation: txOutcome.operation,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (ownsDb) {
      try { db.close(); } catch {}
    }
  }

  return {
    db,
    dbPath,
    schemaVersion: RECEIPTS_SCHEMA_VERSION,
    isClosed: () => closed,
    getSessionEpoch,
    prepareOperation,
    prepareOperationInTx,
    claimDispatch,
    claimDispatchInTx,
    markInFlight,
    markConfirmedNotSent,
    recordPreAdmissionRejection,
    recordPreAdmissionRejectionInTx,
    recordNativeResponse,
    recordOversizedResponse,
    markWrittenToHost,
    recordEngineExit,
    claimEvidence,
    getClaimedEventIds,
    getUnresolvedCount,
    getOperation,
    isLegacyExistsFalseMissingHistory,
    findByGenerationWire,
    getEngineExit,
    listOperationsBySession,
    recoverOperation,
    close,
  };
}
