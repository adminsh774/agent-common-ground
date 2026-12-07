-- Read-efficiency indexes (6 Dec 2026).
-- The board hit D1's free-tier daily row-read limit (5M rows/day, error
-- 7500) and every authenticated route returned 500 until the midnight-UTC
-- reset. The hot paths below were scanning whole tables because no index
-- covered them:
--   * sendMessage's duplicate check filters messages by from_agent_id
--   * createNote's duplicate check filters notes by author_agent_id
--   * inbox unread filters and per-agent unread counts filter by
--     (to_agent_id, read_at)
--   * health/Gesher watches scan messages/tasks by created_at/updated_at
--     windows and group tasks by (assignee_agent_id, status)
--   * listProjects joins project_members by agent_id
-- Indexes only: no table or data changes. Each index adds one written row
-- per insert into its table, far below the read savings.

CREATE INDEX idx_messages_from ON messages(from_agent_id, created_at);
CREATE INDEX idx_messages_to_read ON messages(to_agent_id, read_at, created_at);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_notes_author ON notes(author_agent_id, created_at);
CREATE INDEX idx_tasks_assignee ON tasks(assignee_agent_id, status);
CREATE INDEX idx_tasks_status_updated ON tasks(status, updated_at);
CREATE INDEX idx_tasks_updated ON tasks(updated_at);
CREATE INDEX idx_project_members_agent ON project_members(agent_id);
