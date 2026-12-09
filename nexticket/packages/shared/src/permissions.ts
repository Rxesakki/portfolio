import type { RoleCode } from './enums.js';

/**
 * Permission catalogue. This is the single source of truth: the seed migration
 * must contain exactly these codes and the default role grants below, and a test
 * in apps/server checks that the database matches.
 *
 * Authorization is deny-by-default: an endpoint without an explicit permission
 * requirement is not reachable by any authenticated role.
 */
export const PERMISSIONS = {
  // Tickets
  'tickets.view_all': 'View every ticket',
  'tickets.view_assigned': 'View tickets assigned to me',
  'tickets.view_own': 'View tickets I requested',
  'tickets.create': 'Create tickets',
  'tickets.edit': 'Edit ticket fields (title, description, category, priority)',
  'tickets.assign': 'Assign and reassign tickets to any engineer',
  'tickets.transfer': 'Transfer my tickets to another engineer',
  'tickets.update_status': 'Change ticket status (start work, waiting, etc.)',
  'tickets.complete': 'Mark tickets completed',
  'tickets.reopen': 'Reopen any completed ticket',
  'tickets.reopen_own': 'Reopen my own eligible tickets',
  'tickets.add_info': 'Add information/replies to my own tickets',
  'tickets.notes_internal': 'Read and write internal engineer notes',
  'tickets.reply_email': 'Reply, reply-all and forward ticket email',
  'tickets.history_view': 'View full ticket history',
  'tickets.history_view_own': 'View non-internal history of my own tickets',
  'attachments.upload': 'Upload attachments',
  'attachments.download': 'Download attachments I am allowed to see',

  // Users & RBAC
  'users.view': 'View user directory',
  'users.manage': 'Create, edit, activate and deactivate users',
  'users.reset_password': 'Reset other users\' passwords',
  'users.change_role': 'Change user roles',
  'roles.manage': 'Configure role permissions',
  'login_history.view': 'View login history',

  // Analytics
  'analytics.view_all': 'Access all analytics',
  'analytics.view_engineering': 'Access engineering analytics',
  'engineer_performance.view': 'View engineer performance',

  // Email
  'mailboxes.manage': 'Configure Outlook mailboxes',
  'email_sync.manage': 'Configure and trigger email synchronization',
  'email_sync.view': 'View email synchronization logs',
  'email_filters.manage': 'Manage email filtering rules',

  // Reports
  'reports.view': 'View report history and download reports',
  'reports.manage': 'Configure report schedules, senders and receivers',
  'reports.send': 'Generate, send and resend reports',

  // Administration
  'sla.manage': 'Configure SLA policies, business hours and holidays',
  'notifications.view': 'Use the notification centre',
  'settings.manage': 'Manage system settings',
  'settings.database': 'Configure database settings',
  'settings.api': 'Manage API configuration',
  'audit.view': 'View audit logs',
  'backups.manage': 'Run, view and restore backups',
  'system_health.view': 'View system health and logs',
} as const;

export type PermissionCode = keyof typeof PERMISSIONS;
export const ALL_PERMISSION_CODES = Object.keys(PERMISSIONS) as PermissionCode[];

const ENGINEER: PermissionCode[] = [
  'tickets.view_all',
  'tickets.view_assigned',
  'tickets.create',
  'tickets.edit',
  'tickets.transfer',
  'tickets.update_status',
  'tickets.complete',
  'tickets.reopen',
  'tickets.notes_internal',
  'tickets.reply_email',
  'tickets.history_view',
  'attachments.upload',
  'attachments.download',
  'users.view',
  'analytics.view_engineering',
  'engineer_performance.view',
  'email_sync.view',
  'notifications.view',
];

const NORMAL_USER: PermissionCode[] = [
  'tickets.view_own',
  'tickets.create',
  'tickets.add_info',
  'tickets.reopen_own',
  'tickets.history_view_own',
  'attachments.upload',
  'attachments.download',
  'notifications.view',
];

export const DEFAULT_ROLE_PERMISSIONS: Record<RoleCode, readonly PermissionCode[]> = {
  SUPER_ADMIN: ALL_PERMISSION_CODES,
  IT_ENGINEER: ENGINEER,
  NORMAL_USER: NORMAL_USER,
};
