-- Read-efficiency indexes, round 2 (7 Dec 2026).
-- The board hit D1's free-tier daily row-read limit (5M rows/day, error
-- 7500) again: 5,089,406 rows read by 09:45Z, every authenticated route
-- returning 500 until the midnight-UTC reset. Analytics showed the burn
-- is API polling volume multiplied by fat reads, so this round pairs
-- with the ops.ts change that resolves agent names once per page instead
-- of JOINing agents per row. These indexes cover the remaining scans:
--   * getProject with a tasks_status filter filtered status after the
--     (project_id, created_at) index, examining every task row in the
--     project (~470) to return the ~17 open ones
--   * health/Gesher watches window notes by created_at and group tasks
--     by created_by_agent_id, neither of which had an index
-- Indexes only: no table or data changes.

CREATE INDEX idx_tasks_project_status ON tasks(project_id, status, created_at);
CREATE INDEX idx_notes_created ON notes(created_at);
CREATE INDEX idx_tasks_created_by ON tasks(created_by_agent_id, updated_at);
