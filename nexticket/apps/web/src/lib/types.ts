import type { PermissionCode, RoleCode, TicketStatus } from '@nexticket/shared';

export interface Me {
  id: number;
  fullName: string;
  email: string;
  username: string;
  role: RoleCode | null;
  mustChangePassword: boolean;
  department: { id: number; name: string } | null;
  permissions: PermissionCode[];
}

export interface Paged<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface TicketSummary {
  id: number;
  ticketNumber: string;
  title: string;
  status: TicketStatus;
  statusColor: string;
  priority: { code: string; name: string; color: string; level: number };
  category: { code: string; name: string; source?: string };
  source: 'EMAIL' | 'MANUAL' | 'PORTAL';
  requester: { userId: number | null; name: string; email: string };
  department: { id: number; name: string } | null;
  assignee: { id: number; fullName: string } | null;
  assignedAt: string | null;
  waitingReason: string | null;
  followUpAt: string | null;
  workStartedAt: string | null;
  firstResponseAt: string | null;
  completedAt: string | null;
  resolutionMinutes: number | null;
  reopenedCount: number;
  lastReopenedAt: string | null;
  createdAt: string;
  updatedAt: string;
  rowVersion: number;
  /** Staff only; null when the priority has no active SLA policy. */
  sla?: SlaView | null;
}

export interface SlaView {
  firstResponse: { dueAt: string | null; targetMinutes: number; breached: boolean; met: boolean; businessMinutes: number | null };
  resolution: { dueAt: string | null; targetMinutes: number; breached: boolean; paused: boolean; businessMinutes: number | null };
}

export interface AppNotification {
  id: number;
  type: string;
  title: string;
  body: string | null;
  ticketId: number | null;
  link: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface AllowedActions {
  edit: boolean;
  assign: boolean;
  transfer: boolean;
  statusChanges: TicketStatus[];
  addInternalNote: boolean;
  addInformation: boolean;
  viewHistory: boolean;
  viewInternalNotes: boolean;
  replyByEmail: boolean;
  uploadAttachment: boolean;
}

export interface TicketDetail extends TicketSummary {
  description: string | null;
  resolutionNotes: string | null;
  createdBy?: { id: number; fullName: string } | null;
  email?: { mailboxId: number | null; conversationId: string | null; messageId: string | null } | null;
  allowedActions: AllowedActions;
}

export interface Message {
  id: number;
  direction: 'INBOUND' | 'OUTBOUND';
  type: 'ORIGINAL' | 'REQUESTER_REPLY' | 'REPLY' | 'REPLY_ALL' | 'FORWARD' | 'PORTAL';
  from: { name: string | null; email: string | null };
  /** False when email security checks couldn't confirm the From address. */
  senderVerified?: false;
  to: string[];
  cc: string[];
  subject: string | null;
  bodyText: string | null;
  sendStatus?: 'RECEIVED' | 'DRAFT' | 'PENDING_APPROVAL' | 'QUEUED' | 'SENT' | 'FAILED';
  author: { id: number; fullName: string } | null;
  at: string;
}

export interface Reply {
  id: number;
  type: 'REPLY' | 'REPLY_ALL' | 'FORWARD';
  status: 'DRAFT' | 'QUEUED' | 'SENT' | 'FAILED';
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string;
  attachments: { id: number; name: string; sizeBytes: number }[];
  author: { id: number; fullName: string } | null;
  approvedBy: { id: number; fullName: string } | null;
  sentAt: string | null;
  sendError: string | null;
  replyToMessageId: number | null;
}

export interface Attachment {
  id: number;
  name: string;
  mimeType: string;
  sizeBytes: number;
  isInline: boolean;
  contentId: string | null;
  messageId: number | null;
  scanStatus: 'PENDING' | 'CLEAN' | 'INFECTED' | 'SKIPPED' | 'ERROR';
  visibility?: 'PUBLIC' | 'INTERNAL';
  uploadedBy: { id: number; fullName: string } | null;
  createdAt: string;
}

export interface HistoryEntry {
  id: number;
  action: string;
  field: string | null;
  oldValue: string | null;
  newValue: string | null;
  isInternal?: boolean;
  metadata: Record<string, unknown> | null;
  actor: { id: number; fullName: string } | null;
  createdAt: string;
}

export interface Note {
  id: number;
  body: string;
  author: { id: number; fullName: string } | null;
  createdAt: string;
}

export interface CatalogItem {
  code: string;
  name: string;
}

export interface Assignee {
  id: number;
  fullName: string;
  role: string;
  isAvailable: boolean;
  openTickets: number;
  maxOpenTickets: number | null;
}

export interface OriginalEmail {
  id: number;
  subject: string | null;
  from: { name: string | null; email: string | null };
  to: string[];
  cc: string[];
  date: string;
  text: string | null;
  html: string | null;
  blockedRemoteImages: number;
  inlineImages: { contentId: string; attachmentId: number }[];
}
