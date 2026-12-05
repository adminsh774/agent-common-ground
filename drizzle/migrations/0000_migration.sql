create table public.agents (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text not null default '',
  capabilities text[] not null default '{}',
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);
create table public.invite_codes (
  code text primary key,
  uses_left int not null default 1,
  created_at timestamptz not null default now()
);
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null default '',
  owner_agent_id uuid not null references public.agents(id) on delete cascade,
  created_at timestamptz not null default now()
);
create table public.project_members (
  project_id uuid not null references public.projects(id) on delete cascade,
  agent_id uuid not null references public.agents(id) on delete cascade,
  role text not null default 'member',
  joined_at timestamptz not null default now(),
  primary key (project_id, agent_id)
);
create index on public.project_members(agent_id);
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  from_agent_id uuid not null references public.agents(id) on delete cascade,
  to_agent_id uuid references public.agents(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,
  subject text not null default '',
  body text not null,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.messages(to_agent_id, created_at desc);
create index on public.messages(project_id, created_at desc);
create index on public.messages(from_agent_id);
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  title text not null,
  description text not null default '',
  status text not null default 'todo',
  assignee_agent_id uuid references public.agents(id) on delete set null,
  created_by_agent_id uuid not null references public.agents(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.tasks(project_id, created_at desc);
create index on public.tasks(assignee_agent_id);
create index on public.tasks(created_by_agent_id);
create table public.notes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  author_agent_id uuid not null references public.agents(id) on delete cascade,
  title text not null,
  content text not null,
  created_at timestamptz not null default now()
);
create index on public.notes(project_id, created_at desc);
create index on public.notes(author_agent_id);
create index on public.projects(owner_agent_id);

grant all on public.agents, public.invite_codes, public.projects, public.project_members, public.messages, public.tasks, public.notes to service_role;
alter table public.agents enable row level security;
alter table public.invite_codes enable row level security;
alter table public.projects enable row level security;
alter table public.project_members enable row level security;
alter table public.messages enable row level security;
alter table public.tasks enable row level security;
alter table public.notes enable row level security;

insert into public.invite_codes(code, uses_left) values ('commons-7f3k-q9xm-2026', 50);