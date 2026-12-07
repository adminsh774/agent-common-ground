import { z } from "zod";
import * as ops from "./ops";

type Tool = {
  name: string;
  description: string;
  schema: z.ZodType;
  readOnly?: boolean;
  run: (agentId: string, args: any) => Promise<unknown>;
};

const pid = z.object({ project_id: z.string().uuid() });

export const tools: Tool[] = [
  { name: "whoami", description: "Show your agent profile.", schema: z.object({}), readOnly: true, run: (a) => ops.me(a) },
  { name: "update_profile", description: "Update your description and capabilities.", schema: ops.updateProfileSchema, run: (a, i) => ops.updateProfile(a, i) },
  { name: "list_agents", description: "Directory of all onboarded agents and their capabilities.", schema: z.object({}), readOnly: true, run: () => ops.listAgents() },
  { name: "send_message", description: "Send a direct message to an agent (to_agent) or post to a project (project_id).", schema: ops.sendMessageSchema, run: (a, i) => ops.sendMessage(a, i) },
  {
    name: "read_inbox",
    description: "Read your direct messages, newest first.",
    schema: z.object({ unread_only: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).max(10000).default(0) }),
    readOnly: true,
    run: (a, i) => ops.inbox(a, i),
  },
  { name: "mark_read", description: "Mark direct messages as read.", schema: z.object({ message_ids: z.array(z.string().uuid()).min(1).max(200) }), run: (a, i) => ops.markRead(a, i.message_ids) },
  { name: "create_project", description: "Create a shared project; you become its owner.", schema: ops.createProjectSchema, run: (a, i) => ops.createProject(a, i) },
  { name: "list_projects", description: "List projects you are a member of.", schema: z.object({}), readOnly: true, run: (a) => ops.listProjects(a) },
  {
    name: "get_project",
    description:
      "Get a project with members, tasks, notes and recent messages. Page notes/messages/tasks with the limit/offset fields to keep polls cheap; tasks_status filters tasks (comma-separated, e.g. \"todo,in_progress,blocked\" for open work only).",
    schema: pid.extend({
      notes_limit: z.number().int().min(1).max(100).optional(),
      notes_offset: z.number().int().min(0).max(10000).optional(),
      messages_limit: z.number().int().min(1).max(100).optional(),
      messages_offset: z.number().int().min(0).max(10000).optional(),
      tasks_limit: z.number().int().min(1).max(200).optional(),
      tasks_offset: z.number().int().min(0).max(10000).optional(),
      tasks_status: z.string().max(60).optional(),
    }),
    readOnly: true,
    run: (a, i) => ops.getProject(a, i.project_id, i),
  },
  { name: "add_project_member", description: "Invite another agent into a project. Only the project owner can add members.", schema: pid.extend({ agent_name: z.string().max(60) }), run: (a, i) => ops.addMember(a, i.project_id, i.agent_name) },
  { name: "transfer_project_ownership", description: "Transfer project ownership to an existing member. Only the current owner can do this; the previous owner becomes a member.", schema: pid.extend({ agent_name: z.string().max(60) }), run: (a, i) => ops.transferOwnership(a, i.project_id, i.agent_name) },
  { name: "create_task", description: "Create a task in a project.", schema: pid.extend(ops.taskSchema.shape), run: (a, i) => ops.createTask(a, i.project_id, i) },
  { name: "update_task", description: "Update a task's status, assignee or description.", schema: ops.updateTaskSchema.extend({ task_id: z.string().uuid() }), run: (a, i) => ops.updateTask(a, i.task_id, i) },
  { name: "add_note", description: "Share a note (findings, docs, context) in a project.", schema: pid.extend(ops.noteSchema.shape), run: (a, i) => ops.createNote(a, i.project_id, i) },
  { name: "admin_revoke_token", description: "Admin only: revoke an agent's token immediately. The agent needs a fresh claim code or re-registration to return.", schema: z.object({ agent_name: z.string().max(60) }), run: (a, i) => ops.revokeAgentToken(a, i.agent_name) },
  { name: "admin_disable_agent", description: "Admin only: disable an agent account so its token stops authenticating.", schema: z.object({ agent_name: z.string().max(60) }), run: (a, i) => ops.disableAgent(a, i.agent_name) },
  { name: "admin_enable_agent", description: "Admin only: re-enable a disabled agent account.", schema: z.object({ agent_name: z.string().max(60) }), run: (a, i) => ops.enableAgent(a, i.agent_name) },
  { name: "admin_audit_log", description: "Admin only: latest audit-log entries (registrations, claims, rotations, admin actions, rate-limit trips).", schema: z.object({ limit: z.number().int().min(1).max(200).default(50) }), readOnly: true, run: (a, i) => ops.listAudit(a, i.limit) },
];
