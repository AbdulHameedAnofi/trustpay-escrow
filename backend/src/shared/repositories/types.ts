import { env } from '../../config/env.js';

export function isPrismaEnabled(): boolean {
  return Boolean(env.databaseUrl && env.databaseUrl.trim().length > 0);
}

export interface UserWire {
  id: string;
  stellar_address: string;
  email?: string | null;
  role?: string | null;
  is_client?: boolean | null;
  is_freelancer?: boolean | null;
  notification_preferences?: any;
  created_at?: string | null;
}

export interface MilestoneWire {
  id: string;
  project_id: string;
  milestone_index: number;
  title: string;
  description: string | null;
  amount: number;
  status: string | null;
  due_date: string | null;
  revision_limit: number | null;
  deliverable_type: string | null;
  submitted_at: string | null;
  auto_release_at: string | null;
  last_reminder_day: number | null;
  created_at: string | null;
  // Optional extended fields preserved from Supabase rows
  revisions_remaining?: number | null;
  deliverable_hash?: string | null;
  deliverable_url?: string | null;
  deliverable_notes?: string | null;
  revision_note?: string | null;
  revision_checklist?: string[] | null;
  revision_attachments?: any[] | null;
  start_date?: string | null;
  depends_on?: number[] | null;
}

export interface ProjectFileWire {
  id: string;
  project_id: string;
  file_name: string;
  file_url: string;
  file_type: string | null;
  file_size: number | null;
  uploaded_by: string | null;
  created_at: string | null;
}

export interface ProposalWire {
  id: string;
  project_id: string;
  freelancer_address: string;
  cover_note: string;
  portfolio_url: string | null;
  status: string | null;
  created_at: string | null;
  counter_offer?: any;
  negotiation_status?: string | null;
}

export interface ProjectWire {
  id: string;
  title: string;
  description: string;
  category: string | null;
  client_id: string | null;
  freelancer_id: string | null;
  arbiter_id: string | null;
  status: string | null;
  budget: number;
  deadline: string | null;
  visibility: string | null;
  contract_id: string | null;
  project_id_onchain: number | string | null;
  token: string | null;
  token_address: string | null;
  yield_enabled: boolean | null;
  estimated_yield: number | null;
  yield_earned_client: number | null;
  yield_earned_platform: number | null;
  blend_pool_address: string | null;
  created_at: string | null;
  client?: { stellar_address: string } | null;
  freelancer?: { stellar_address: string } | null;
  arbiter?: { stellar_address: string } | null;
  client_address?: string | null;
  freelancer_address?: string | null;
  arbiter_address?: string | null;
  milestones?: MilestoneWire[];
  files?: ProjectFileWire[];
  attachments?: string[];
  proposals?: ProposalWire[];
  applicants?: any[];
}

export interface EnrichedMilestoneWire extends MilestoneWire {
  projects: {
    id: string;
    title: string;
    client_id: string | null;
    freelancer_id: string | null;
    client: { stellar_address: string } | null;
    freelancer: { stellar_address: string } | null;
  } | null;
}

export function toIsoString(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

export function toNumber(val: any): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'object' && typeof val.toNumber === 'function') return val.toNumber();
  const parsed = Number(val);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function toNullableNumber(val: any): number | null {
  if (val === null || val === undefined) return null;
  return toNumber(val);
}

export function mapPrismaUserToWire(u: any): UserWire {
  return {
    id: u.id,
    stellar_address: u.stellarAddress,
    email: u.email ?? null,
    role: u.role ?? null,
    is_client: u.isClient ?? true,
    is_freelancer: u.isFreelancer ?? true,
    notification_preferences: u.notificationPreferences ?? null,
    created_at: toIsoString(u.createdAt),
  };
}

export function mapPrismaMilestoneToWire(m: any): MilestoneWire {
  return {
    id: m.id,
    project_id: m.projectId,
    milestone_index: m.milestoneIndex,
    title: m.title,
    description: m.description ?? null,
    amount: toNumber(m.amount),
    status: m.status ?? 'pending',
    due_date: toIsoString(m.dueDate),
    revision_limit: m.revisionLimit ?? 0,
    deliverable_type: m.deliverableType ?? null,
    submitted_at: toIsoString(m.submittedAt),
    auto_release_at: toIsoString(m.autoReleaseAt),
    last_reminder_day: m.lastReminderDay ?? 0,
    created_at: toIsoString(m.createdAt),
  };
}

export function mapPrismaFileToWire(f: any): ProjectFileWire {
  return {
    id: f.id,
    project_id: f.projectId,
    file_name: f.fileName,
    file_url: f.fileUrl,
    file_type: f.fileType ?? null,
    file_size: toNullableNumber(f.fileSize),
    uploaded_by: f.uploadedBy ?? null,
    created_at: toIsoString(f.createdAt),
  };
}

export function mapPrismaProposalToWire(p: any): ProposalWire {
  return {
    id: p.id,
    project_id: p.projectId,
    freelancer_address: p.freelancerAddress,
    cover_note: p.coverNote,
    portfolio_url: p.portfolioUrl ?? null,
    status: p.status ?? 'pending',
    created_at: toIsoString(p.createdAt),
  };
}

export function mapApplicantFromProposal(p: ProposalWire) {
  const addr = p.freelancer_address || '';
  return {
    id: p.id,
    project_id: p.project_id,
    stellar_address: addr,
    freelancer_address: addr,
    name: addr.length >= 10 ? `${addr.substring(0, 6)}...${addr.substring(addr.length - 4)}` : addr,
    pitch: p.cover_note,
    cover_note: p.cover_note,
    portfolio_url: p.portfolio_url,
    status: p.status,
    created_at: p.created_at,
    granted: p.status === 'accepted',
    counter_offer: p.counter_offer || null,
    negotiation_status: p.negotiation_status || 'none',
  };
}

export function mapPrismaProjectToWire(proj: any): ProjectWire {
  const clientAddress = proj.client?.stellarAddress ?? null;
  const freelancerAddress = proj.freelancer?.stellarAddress ?? null;
  const arbiterAddress = proj.arbiter?.stellarAddress ?? null;

  const milestones = Array.isArray(proj.milestones)
    ? proj.milestones.map(mapPrismaMilestoneToWire)
    : undefined;
  const files = Array.isArray(proj.projectFiles)
    ? proj.projectFiles.map(mapPrismaFileToWire)
    : undefined;
  const proposals = Array.isArray(proj.proposals)
    ? proj.proposals.map(mapPrismaProposalToWire)
    : undefined;

  const wire: ProjectWire = {
    id: proj.id,
    title: proj.title,
    description: proj.description,
    category: proj.category ?? null,
    client_id: proj.clientId ?? null,
    freelancer_id: proj.freelancerId ?? null,
    arbiter_id: proj.arbiterId ?? null,
    status: proj.status ?? 'draft',
    budget: toNumber(proj.budget),
    deadline: toIsoString(proj.deadline),
    visibility: proj.visibility ?? 'public',
    contract_id: proj.contractId ?? null,
    project_id_onchain:
      proj.projectIdOnchain !== null && proj.projectIdOnchain !== undefined
        ? Number(proj.projectIdOnchain)
        : null,
    token: proj.token ?? 'USDC',
    token_address: proj.tokenAddress ?? null,
    yield_enabled: proj.yieldEnabled ?? false,
    estimated_yield: toNullableNumber(proj.estimatedYield),
    yield_earned_client: toNullableNumber(proj.yieldEarnedClient),
    yield_earned_platform: toNullableNumber(proj.yieldEarnedPlatform),
    blend_pool_address: proj.blendPoolAddress ?? null,
    created_at: toIsoString(proj.createdAt),
    client: clientAddress ? { stellar_address: clientAddress } : null,
    freelancer: freelancerAddress ? { stellar_address: freelancerAddress } : null,
    client_address: clientAddress,
    freelancer_address: freelancerAddress,
  };

  if (proj.arbiter !== undefined) {
    wire.arbiter = arbiterAddress ? { stellar_address: arbiterAddress } : null;
    wire.arbiter_address = arbiterAddress;
  }
  if (milestones !== undefined) {
    wire.milestones = milestones;
  }
  if (files !== undefined) {
    wire.files = files;
    wire.attachments = files.map((f: ProjectFileWire) => f.file_url || f.file_name);
  }
  if (proposals !== undefined) {
    wire.proposals = proposals;
    wire.applicants = proposals.map(mapApplicantFromProposal);
  }

  return wire;
}
