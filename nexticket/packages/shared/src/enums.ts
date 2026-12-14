// Domain enums shared by server, web UI and desktop shell.
// The string values are stored verbatim in MySQL ENUM columns — change both together.

export const ROLE_CODES = ['SUPER_ADMIN', 'IT_ENGINEER', 'NORMAL_USER'] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

export const USER_STATUSES = ['ACTIVE', 'INACTIVE', 'LOCKED', 'INVITED'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const TICKET_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
  'WAITING_FOR_RESPONSE',
  'COMPLETED',
  'REOPENED',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** UI indicator colour per status (Module 05). */
export const TICKET_STATUS_COLORS: Record<TicketStatus, 'red' | 'orange' | 'yellow' | 'green' | 'blue'> = {
  OPEN: 'red',
  IN_PROGRESS: 'orange',
  WAITING_FOR_RESPONSE: 'yellow',
  COMPLETED: 'green',
  REOPENED: 'blue',
};

/**
 * Allowed lifecycle transitions. Anything not listed is rejected by the server.
 * COMPLETED tickets can only move to REOPENED; REOPENED behaves like OPEN.
 */
export const TICKET_STATUS_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  OPEN: ['IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED'],
  IN_PROGRESS: ['WAITING_FOR_RESPONSE', 'COMPLETED', 'OPEN'],
  WAITING_FOR_RESPONSE: ['IN_PROGRESS', 'COMPLETED'],
  COMPLETED: ['REOPENED'],
  REOPENED: ['IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED'],
};

export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  return TICKET_STATUS_TRANSITIONS[from].includes(to);
}

export const PRIORITY_CODES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
export type PriorityCode = (typeof PRIORITY_CODES)[number];
export const DEFAULT_PRIORITY: PriorityCode = 'MEDIUM';

export const CATEGORY_CODES = [
  'NETWORK',
  'VPN',
  'INTERNET',
  'HARDWARE',
  'SOFTWARE',
  'CRM',
  'ERP',
  'EMAIL',
  'SERVER',
  'USER_ACCESS',
  'SECURITY',
  'OTHER',
] as const;
export type CategoryCode = (typeof CATEGORY_CODES)[number];

export const TICKET_SOURCES = ['EMAIL', 'MANUAL', 'PORTAL'] as const;
export type TicketSource = (typeof TICKET_SOURCES)[number];

export const HEALTH_STATES = ['HEALTHY', 'WARNING', 'FAILED'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** All business-facing dates are shown and reported in this zone; storage is UTC. */
export const DISPLAY_TIMEZONE = 'Asia/Kolkata';
