-- URGENT Production restore (2026-12-04) — DRAFT, NOT applied to Preview or
-- Production. Review, then run manually against the intended environment
-- only after explicit approval.
--
-- Background: 20261117_weekly_deadline_and_rep_report_editing.sql unified
-- the Manager and Sales Rep deadlines onto a single Thursday 11:59 PM
-- America/New_York cutoff. That silently moved the Manager cutoff ~16
-- hours earlier than before (Friday 4:00 PM -> Friday 12:00 AM). On the
-- first reporting week-end after it went live in Production (the week of
-- 2026-11-30), this locked out the large majority of Managers (15 of 16
-- active Managers had not yet filed their report when the new, earlier
-- cutoff hit — confirmed via live, read-only Production investigation).
-- This migration restores the Manager cutoff to its own independent Friday
-- 4:00 PM boundary, PERMANENTLY — this is not a temporary, week-scoped
-- exception.
--
-- Scope: this touches ONLY the Manager-facing functions below. The Sales
-- Rep deadline (rep_report_submission_cutoff_passed, save_rep_report_draft,
-- submit_rep_report, resubmit_rejected_rep_report — all introduced/updated
-- by 20261117_weekly_deadline_and_rep_report_editing.sql) is completely
-- untouched by this file and remains Thursday 11:59 PM, as approved.
-- caller_is_active(), the global-viewer/peer-visibility policies, and the
-- Sales Admin completed-reports-only restriction (all later 2026-11-24
-- migrations) are likewise untouched — this file contains no DROP, no
-- ALTER TABLE, and no policy change of any kind.
--
-- Historical reports, feedback, reporting hierarchy, permissions, and the
-- three employee revocations already applied this phase are all preserved
-- — this file never touches rep_manager_assignments, rep_reports,
-- rep_report_feedback, profiles, approved_employees, or auth.* at all.
-- Tina Arcarese's existing auto-submitted report for the week of
-- 2026-11-30 (status, content, submitted_at, submission_source) is a data
-- row this migration never writes to — it is preserved exactly as-is by
-- construction, not by a special case.
--
-- reports_enforce_manager_edit_cutoff()'s body below is byte-for-byte
-- identical to the one already reviewed, tested, and previously live in
-- Production via supabase/migrations/20260917_manager_edit_cutoff_4pm.sql
-- — restored here via CREATE OR REPLACE, not reinvented. The
-- admin-exemption logic and the status-regression guard are unchanged from
-- that version.
--
-- The whole file runs as one explicit transaction: if the read-only
-- self-test at the bottom finds anything wrong, the function replacements
-- above are rolled back too — Production is never left in a half-applied
-- state.
--
-- The self-test below is READ-ONLY: it calls only the two pure SQL
-- predicate functions (manager_report_edit_cutoff_passed,
-- rep_report_submission_cutoff_passed) with a hypothetical week and
-- explicit instants — it never INSERTs, UPDATEs, or DELETEs any row, and
-- never touches a real employee's profile or report. The trigger's own
-- row-level behavior (admin exemption, status-regression guard) was
-- already exhaustively exercised against synthetic data in the local
-- sandbox and is not re-verified here.
BEGIN;

CREATE OR REPLACE FUNCTION reports_enforce_manager_edit_cutoff()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  acting_role text;
  acting_submits boolean;
  friday_date date;
  edit_cutoff timestamptz;
BEGIN
  SELECT role, submits_weekly_report INTO acting_role, acting_submits
  FROM public.profiles WHERE id = auth.uid();

  IF acting_role = 'admin' AND NOT (coalesce(acting_submits, false) AND NEW.manager_id = auth.uid()) THEN
    RETURN NEW;
  END IF;

  friday_date := NEW.week_start_date + 4;
  edit_cutoff := (friday_date + time '16:00') AT TIME ZONE 'America/New_York';

  IF now() >= edit_cutoff THEN
    RAISE EXCEPTION 'MANAGER_EDIT_LOCKED: Editing is closed for this reporting week.';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'submitted' AND NEW.status IS DISTINCT FROM 'submitted' THEN
    RAISE EXCEPTION 'MANAGER_STATUS_REGRESSION_BLOCKED: An already-submitted report cannot be changed back to draft.';
  END IF;

  RETURN NEW;
END;
$$;

-- manager_report_edit_cutoff_passed() — the standalone predicate used by
-- import_rep_report_for_consolidation (Phase 1C). Restored to the same
-- Friday 4:00 PM formula as the trigger above, for the same reason.
CREATE OR REPLACE FUNCTION public.manager_report_edit_cutoff_passed(
  p_week_start_date date,
  p_now timestamptz DEFAULT clock_timestamp()
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT p_now >= ((p_week_start_date + 4 + time '16:00') AT TIME ZONE 'America/New_York');
$$;

-- rep_report_submission_cutoff_passed() is DELIBERATELY NOT touched here —
-- the Sales Rep deadline (Thursday 11:59 PM / Friday 00:00:00 lock) is
-- unaffected by this restore. See
-- supabase/drafts/20261117_weekly_deadline_and_rep_report_editing.sql for
-- its current, unchanged definition.

-- ---------------------------------------------------------------------------
-- Self-test — READ-ONLY, no table writes, no real employee data touched.
-- Hypothetical reference week: Monday 2099-05-04 (far future, never a real
-- reporting week) -> Thursday 2099-05-07, Friday 2099-05-08.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  -- Manager (restored): still open at Friday 3:59:59 PM ET, locked exactly
  -- at Friday 4:00:00 PM ET (the trigger's own now() >= edit_cutoff uses
  -- the identical >= boundary, so these two functions must agree).
  IF public.manager_report_edit_cutoff_passed(
    '2099-05-04'::date, ('2099-05-08'::date + time '15:59:59') AT TIME ZONE 'America/New_York'
  ) THEN
    RAISE EXCEPTION 'Test 1 FAILED: manager_report_edit_cutoff_passed reported passed at Friday 3:59:59 PM ET — must still be open.';
  END IF;

  IF NOT public.manager_report_edit_cutoff_passed(
    '2099-05-04'::date, ('2099-05-08'::date + time '16:00:00') AT TIME ZONE 'America/New_York'
  ) THEN
    RAISE EXCEPTION 'Test 1 FAILED: manager_report_edit_cutoff_passed reported NOT passed exactly at Friday 4:00:00 PM ET — the lock must begin here.';
  END IF;
  RAISE NOTICE 'Test 1 PASSED: manager_report_edit_cutoff_passed locks exactly at Friday 4:00 PM ET, open through 3:59:59 PM.';

  -- Sales Rep (untouched): still open through the whole 11:59 PM Thursday
  -- minute, locked exactly at Friday 12:00:00 AM ET.
  IF public.rep_report_submission_cutoff_passed(
    '2099-05-04'::date, ('2099-05-07'::date + time '23:59:59') AT TIME ZONE 'America/New_York'
  ) THEN
    RAISE EXCEPTION 'Test 2 FAILED: rep_report_submission_cutoff_passed reported passed at Thursday 11:59:59 PM ET — the Sales Rep deadline must be untouched by this restore and still open through the whole minute.';
  END IF;

  IF NOT public.rep_report_submission_cutoff_passed(
    '2099-05-04'::date, ('2099-05-08'::date + time '00:00:00') AT TIME ZONE 'America/New_York'
  ) THEN
    RAISE EXCEPTION 'Test 2 FAILED: rep_report_submission_cutoff_passed reported NOT passed exactly at Friday 12:00:00 AM ET.';
  END IF;
  RAISE NOTICE 'Test 2 PASSED: rep_report_submission_cutoff_passed (Sales Rep) is untouched by this restore — still locks exactly at Friday 12:00 AM ET, open through Thursday 11:59:59 PM.';
END $$;

COMMIT;
