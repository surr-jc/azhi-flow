-- Spend limits in GitHub Copilot AI credits as well as money. A credit limit sums usage_records.credits.
ALTER TABLE budgets ADD COLUMN unit text NOT NULL DEFAULT 'usd' CHECK (unit IN ('usd','copilot_credits'));
ALTER TABLE budgets DROP CONSTRAINT budgets_workspace_id_workflow_id_period_key;
ALTER TABLE budgets ADD CONSTRAINT budgets_scope_key UNIQUE NULLS NOT DISTINCT (workspace_id, workflow_id, period, unit);
