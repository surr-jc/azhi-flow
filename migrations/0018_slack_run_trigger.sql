-- Runs started from Slack (the /azhi command, an @azhi mention, or an assistant action confirmed in Slack)
-- were stored with trigger 'api'. Both paths record the run in slack_run_threads, so that table names them
-- exactly. Only the column the run list shows changes; the run's snapshot and its events keep what was recorded.
UPDATE runs SET trigger = 'slack'
WHERE trigger = 'api' AND id IN (SELECT run_id FROM slack_run_threads WHERE slack_run_threads.workspace_id = runs.workspace_id);
