// managerEditLock.ts imports easternTime.js (not .ts) so it type-checks
// correctly under tsconfig.app.json's bundler resolution (Vite/esbuild
// resolves it to the real .ts file) — the same reason documented in
// src/utils/week.test.ts. Node's own bare runtime does NOT resolve a .js
// specifier to a sibling .ts file, so `node --test src/lib/managerEditLock.test.ts`
// directly will fail with MODULE_NOT_FOUND. To actually run this, compile
// this file plus managerEditLock.ts/easternTime.ts with the project's own
// TypeScript compiler (module/moduleResolution: nodenext, matching
// tsconfig.api.json) to a scratch directory and run the compiled output —
// nothing here needs installing, this is only a run-command limitation.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  getManagerWriteLockReason,
  MANAGER_WRITE_LOCK_MESSAGES,
  EDIT_CUTOFF_WEEKDAY,
  EDIT_CUTOFF_HOUR,
  EDIT_CUTOFF_MINUTE,
  resolveSaveStatus,
} from './managerEditLock.ts'

// URGENT restore (2026-12-04): the Manager cutoff is back to its own
// independent Friday 4:00 PM America/New_York boundary — see
// managerEditLock.ts's own header comment for why. Reference instants:
// 2026-01-09 Friday / EST, 2026-07-10 Friday / EDT (same reference Fridays
// used elsewhere in this codebase, e.g. week.test.ts).
const EST_FRI_4PM_UTC = '2026-01-09T21:00:00.000Z' // Fri 16:00 EST
const EDT_FRI_4PM_UTC = '2026-07-10T20:00:00.000Z' // Fri 16:00 EDT

function minutesFrom(iso: string, offsetMinutes: number): Date {
  return new Date(new Date(iso).getTime() + offsetMinutes * 60_000)
}

function secondsFrom(iso: string, offsetSeconds: number): Date {
  return new Date(new Date(iso).getTime() + offsetSeconds * 1_000)
}

describe('cutoff constant matches the restored business rule', () => {
  test('URGENT restore (2026-12-04): the Manager cutoff is Friday 4:00 PM, independent of the Sales Rep deadline', () => {
    assert.equal(EDIT_CUTOFF_WEEKDAY, 'Fri')
    assert.equal(EDIT_CUTOFF_HOUR, 16)
    assert.equal(EDIT_CUTOFF_MINUTE, 0)
  })
})

for (const [label, fourPm] of [
  ['EST (January)', EST_FRI_4PM_UTC],
  ['EDT (July)', EDT_FRI_4PM_UTC],
] as const) {
  describe(`getManagerWriteLockReason — ${label}`, () => {
    test('Friday 3:59 PM: neither a new nor an existing report is locked', () => {
      const t = minutesFrom(fourPm, -1)
      assert.equal(getManagerWriteLockReason(true, t), null)
      assert.equal(getManagerWriteLockReason(false, t), null)
    })

    test('Friday 3:59:59 PM: still editable, one second before the deadline minute', () => {
      const t = secondsFrom(fourPm, -1)
      assert.equal(getManagerWriteLockReason(true, t), null)
      assert.equal(getManagerWriteLockReason(false, t), null)
    })

    test('Friday 4:00:00 PM through 4:00:59 PM (the whole deadline minute): still editable, not yet locked', () => {
      for (const offset of [0, 30, 59]) {
        const t = secondsFrom(fourPm, offset)
        assert.equal(getManagerWriteLockReason(true, t), null, `isNewReport=true at +${offset}s`)
        assert.equal(getManagerWriteLockReason(false, t), null, `isNewReport=false at +${offset}s`)
      }
    })

    test('Friday 4:01 PM: BOTH a brand-new report and an existing report are edit_locked — the lock begins here', () => {
      const t = minutesFrom(fourPm, 1)
      assert.equal(getManagerWriteLockReason(true, t), 'edit_locked')
      assert.equal(getManagerWriteLockReason(false, t), 'edit_locked')
    })

    test('Friday later in the evening: both remain edit_locked', () => {
      const t = minutesFrom(fourPm, 6 * 60)
      assert.equal(getManagerWriteLockReason(true, t), 'edit_locked')
      assert.equal(getManagerWriteLockReason(false, t), 'edit_locked')
    })

    test('Saturday: both remain edit_locked — the weekend lock is unaffected', () => {
      const t = minutesFrom(fourPm, 24 * 60)
      assert.equal(getManagerWriteLockReason(true, t), 'edit_locked')
      assert.equal(getManagerWriteLockReason(false, t), 'edit_locked')
    })

    test('Sunday: both remain edit_locked — the weekend lock is unaffected', () => {
      const t = minutesFrom(fourPm, 2 * 24 * 60)
      assert.equal(getManagerWriteLockReason(true, t), 'edit_locked')
      assert.equal(getManagerWriteLockReason(false, t), 'edit_locked')
    })

    test('Monday (new reporting week): neither is locked — the lock does not carry into the next week', () => {
      const t = minutesFrom(fourPm, 3 * 24 * 60)
      assert.equal(getManagerWriteLockReason(true, t), null)
      assert.equal(getManagerWriteLockReason(false, t), null)
    })
  })
}

describe('MANAGER_WRITE_LOCK_MESSAGES', () => {
  test('has a non-empty message for the one remaining lock reason', () => {
    assert.ok(MANAGER_WRITE_LOCK_MESSAGES.edit_locked.length > 0)
  })

  test('the obsolete new_report_locked reason no longer exists on the messages map', () => {
    assert.equal('new_report_locked' in MANAGER_WRITE_LOCK_MESSAGES, false)
  })
})

// Regression test for the exact stale-tab scenario: a manager's local state
// still shows 'draft' (they had the form open before the cutoff), the
// scheduled auto-submit already flipped the database row to 'submitted' in
// the background, and the manager saves their edits again shortly after.
// The save must persist their content — expressed here as "use a
// content-only update, never an upsert that would set status" — while
// status remains 'submitted', never regressing to 'draft'.
describe('resolveSaveStatus — stale local draft vs. already-submitted database row', () => {
  test('stale local draft + database already submitted + edit after auto-submit -> content saved, status stays submitted', () => {
    const resolution = resolveSaveStatus('draft', false, 'submitted')
    assert.equal(resolution.mode, 'content-only', 'must persist content without touching status/submitted_at/submission_source')
    assert.equal(resolution.status, 'submitted', 'status must remain submitted, never regress to draft')
  })

  test('normal case: database genuinely still a draft -> proceeds as a normal upsert to draft', () => {
    const resolution = resolveSaveStatus('draft', false, 'draft')
    assert.equal(resolution.mode, 'upsert')
    assert.equal(resolution.status, 'draft')
  })

  test('a brand-new report (isNewReport=true) is never treated as a stale-submitted regression, even if currentDbStatus is somehow submitted', () => {
    // Defensive case — isNewReport=true should mean no row exists at all,
    // so currentDbStatus would normally be null here; this pins the
    // decision to isNewReport taking precedence regardless.
    const resolution = resolveSaveStatus('draft', true, 'submitted')
    assert.equal(resolution.mode, 'upsert')
    assert.equal(resolution.status, 'draft')
  })

  test('a genuine Submit request (requestedStatus=submitted) is never diverted to content-only, regardless of current database status', () => {
    assert.deepEqual(resolveSaveStatus('submitted', false, 'draft'), { mode: 'upsert', status: 'submitted' })
    assert.deepEqual(resolveSaveStatus('submitted', false, 'submitted'), { mode: 'upsert', status: 'submitted' })
  })

  test('no current database row yet (currentDbStatus=null) is treated as a normal upsert, not a regression case', () => {
    const resolution = resolveSaveStatus('draft', false, null)
    assert.equal(resolution.mode, 'upsert')
    assert.equal(resolution.status, 'draft')
  })
})
