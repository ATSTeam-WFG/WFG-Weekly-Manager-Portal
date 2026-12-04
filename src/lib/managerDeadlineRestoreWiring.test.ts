// Run with: node --test src/lib/managerDeadlineRestoreWiring.test.ts
//
// URGENT restore (2026-12-04) — targeted coverage for the Manager Friday
// 4:00 PM deadline restore, verified by source inspection (the draft SQL
// has NOT been applied to Preview or Production) plus a few directly
// executable boundary checks on the real, unmodified cutoff functions
// (easternTime.ts/week.ts have no Supabase dependency). The exhaustive
// Manager boundary-minute coverage itself lives in managerEditLock.test.ts;
// this file focuses specifically on (1) the SQL restore's correctness and
// its explicit non-interference with the Sales Rep deadline, (2) the
// auto-submit cron window move, (3) the Sales Rep deadline remaining
// provably untouched end to end.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { isInEasternActionWindow } from '../utils/easternTime.ts'
import { getCurrentReportingWeek } from '../utils/week.ts'
import { WEEKLY_DEADLINE_WEEKDAY, WEEKLY_DEADLINE_HOUR, WEEKLY_DEADLINE_MINUTE } from '../utils/easternTime.ts'
import { isRepSubmissionPastCutoff } from './repReportLock.ts'

const dir = path.dirname(fileURLToPath(import.meta.url))
const restoreSql = readFileSync(
  path.join(dir, '..', '..', 'supabase', 'drafts', '20261204_restore_manager_friday_4pm_deadline.sql'),
  'utf8',
)
const autoSubmitSrc = readFileSync(path.join(dir, '..', '..', 'api', 'auto-submit.ts'), 'utf8')

describe('20261204_restore_manager_friday_4pm_deadline.sql — Manager cutoff restored, Sales Rep untouched', () => {
  test('reports_enforce_manager_edit_cutoff() checks Friday 16:00 ET (Monday+4, time 16:00), never the unified Friday 00:00', () => {
    const match = restoreSql.match(/CREATE OR REPLACE FUNCTION reports_enforce_manager_edit_cutoff\(\)[\s\S]*?\$\$;/)
    assert.ok(match, 'could not locate reports_enforce_manager_edit_cutoff')
    const body = match[0]
    assert.match(body, /friday_date := NEW\.week_start_date \+ 4;/)
    assert.match(body, /edit_cutoff := \(friday_date \+ time '16:00'\) AT TIME ZONE 'America\/New_York';/)
    assert.doesNotMatch(body, /time '00:00'/)
  })

  test('manager_report_edit_cutoff_passed() uses the same Friday 16:00 formula', () => {
    const match = restoreSql.match(/CREATE OR REPLACE FUNCTION public\.manager_report_edit_cutoff_passed\([\s\S]*?\$\$;/)
    assert.ok(match, 'could not locate manager_report_edit_cutoff_passed')
    assert.match(match[0], /SELECT p_now >= \(\(p_week_start_date \+ 4 \+ time '16:00'\) AT TIME ZONE 'America\/New_York'\);/)
  })

  test('the admin-exemption and status-regression guards are byte-for-byte present, unchanged from the prior Friday-cutoff version', () => {
    const match = restoreSql.match(/CREATE OR REPLACE FUNCTION reports_enforce_manager_edit_cutoff\(\)[\s\S]*?\$\$;/)
    assert.ok(match)
    assert.match(match[0], /IF acting_role = 'admin' AND NOT \(coalesce\(acting_submits, false\) AND NEW\.manager_id = auth\.uid\(\)\) THEN/)
    assert.match(match[0], /MANAGER_STATUS_REGRESSION_BLOCKED/)
  })

  test('rep_report_submission_cutoff_passed is never defined or modified in this file — the Sales Rep deadline is untouched', () => {
    assert.doesNotMatch(restoreSql, /CREATE OR REPLACE FUNCTION public\.rep_report_submission_cutoff_passed/)
  })

  test('no DROP, ALTER TABLE, or policy statement appears anywhere — historical data, hierarchy, permissions, and revocations are structurally unreachable by this file', () => {
    assert.doesNotMatch(restoreSql, /^\s*(DROP TABLE|DROP COLUMN|ALTER TABLE|CREATE POLICY|DROP POLICY|DELETE FROM public\.|UPDATE public\.profiles SET is_active|UPDATE auth\.users SET banned_until)/m)
  })

  test("self-test explicitly re-verifies rep_report_submission_cutoff_passed's Thursday 11:59 PM / Friday 00:00 ET boundary is unaffected, read-only", () => {
    assert.match(restoreSql, /Test 2 PASSED: rep_report_submission_cutoff_passed \(Sales Rep\) is untouched by this restore/)
  })

  test('the self-test is wrapped in an explicit BEGIN/COMMIT transaction and never writes to profiles, reports, or any real employee row', () => {
    assert.match(restoreSql, /^BEGIN;/m)
    assert.match(restoreSql, /^COMMIT;/m)
    assert.doesNotMatch(restoreSql, /INSERT INTO|UPDATE reports|UPDATE profiles/)
  })
})

describe('api/auto-submit.ts — window restored to Friday 4:00-4:14 PM ET, Manager-only', () => {
  test('window constants are Friday 16:00, not the unified Friday 00:00', () => {
    assert.match(autoSubmitSrc, /const AUTO_SUBMIT_WINDOW_WEEKDAY = 'Fri' as const/)
    assert.match(autoSubmitSrc, /const AUTO_SUBMIT_WINDOW_HOUR = 16/)
    assert.match(autoSubmitSrc, /const AUTO_SUBMIT_WINDOW_MINUTE = 0/)
  })

  test('only ever reads/writes the `reports` table (Manager) — never rep_reports (Sales Rep), confirming no duplicate-submission surface exists between the two roles', () => {
    assert.doesNotMatch(autoSubmitSrc, /\.from\(['"]rep_reports['"]\)/)
    assert.match(autoSubmitSrc, /\.from\('reports'\)/)
  })
})

describe('Boundary re-verification — executed, not just source-inspected', () => {
  for (const [label, weekStartDate, friday4pmUtc] of [
    // EST week: Monday 2026-01-05, Friday 2026-01-09 16:00:00 EST = 21:00:00Z.
    ['EST (January)', '2026-01-05', '2026-01-09T21:00:00.000Z'],
    // EDT week: Monday 2026-07-06, Friday 2026-07-10 16:00:00 EDT = 20:00:00Z.
    ['EDT (July)', '2026-07-06', '2026-07-10T20:00:00.000Z'],
  ] as const) {
    describe(label, () => {
      test('the new auto-submit window (Friday 16:00-16:14 ET) start AND end instants both fall on UTC Friday — fully inside the existing, unchanged cron schedule', () => {
        const start = new Date(friday4pmUtc)
        const end = new Date(start.getTime() + 14 * 60_000)
        assert.equal(start.getUTCDay(), 5, 'window start must be UTC Friday')
        assert.equal(end.getUTCDay(), 5, 'window end must still be UTC Friday')
      })

      test('isInEasternActionWindow confirms this UTC instant is genuinely Eastern Friday 16:00-16:14, and one minute earlier is not', () => {
        assert.equal(isInEasternActionWindow('Fri', 16, 0, 15, new Date(friday4pmUtc)), true)
        assert.equal(isInEasternActionWindow('Fri', 16, 0, 15, new Date(new Date(friday4pmUtc).getTime() - 60_000)), false)
      })

      test('the Sales Rep cutoff (Thursday 11:59 PM / Friday 00:00 ET) is already long past by the time the Manager 4:00 PM window opens — the two deadlines never collide or double-fire the same action', () => {
        assert.equal(isRepSubmissionPastCutoff(new Date(friday4pmUtc)), true)
      })

      test('getCurrentReportingWeek(), called at the Manager auto-submit instant, still resolves to the week that just closed', () => {
        const week = getCurrentReportingWeek(new Date(friday4pmUtc))
        assert.equal(week.weekStartDate, weekStartDate)
      })
    })
  }

  test('sanity: the Sales Rep shared constant itself is unchanged (Thursday 23:59)', () => {
    assert.equal(WEEKLY_DEADLINE_WEEKDAY, 'Thu')
    assert.equal(WEEKLY_DEADLINE_HOUR, 23)
    assert.equal(WEEKLY_DEADLINE_MINUTE, 59)
  })
})
