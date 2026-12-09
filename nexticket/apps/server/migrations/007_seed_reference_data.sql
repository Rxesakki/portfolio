-- 007: Reference/configuration data required for the system to operate.
-- No people, departments or tickets are seeded: the first Super Admin is created through
-- the one-time setup flow, and everything else is entered by administrators.

-- Roles ---------------------------------------------------------------------------------
INSERT INTO roles (code, name, description, is_system) VALUES
  ('SUPER_ADMIN', 'Super Admin', 'Full system control', 1),
  ('IT_ENGINEER', 'IT Engineer', 'Works and resolves support tickets', 1),
  ('NORMAL_USER', 'Normal User', 'Raises and tracks own support requests', 1);

-- Ticket categories (keywords drive automatic categorisation; first match by sort order wins,
-- with VPN/Email/etc. ahead of the broader Network/Software buckets) -------------------------
INSERT INTO ticket_categories (code, name, sort_order, keywords) VALUES
  ('SECURITY',    'Security',    10, JSON_ARRAY('phishing','malware','virus','ransomware','suspicious','hacked','compromised','security','antivirus','spam attack')),
  ('VPN',         'VPN',         20, JSON_ARRAY('vpn','forticlient','anyconnect','globalprotect','remote access','tunnel')),
  ('EMAIL',       'Email',       30, JSON_ARRAY('outlook','email','e-mail','mailbox','exchange','calendar','shared mailbox','distribution list')),
  ('USER_ACCESS', 'User Access', 40, JSON_ARRAY('password','reset','locked out','account locked','access','permission','login','log in','sign in','mfa','2fa','new user','onboarding','offboarding')),
  ('CRM',         'CRM',         50, JSON_ARRAY('crm','salesforce','dynamics crm','hubspot','zoho crm','leads')),
  ('ERP',         'ERP',         60, JSON_ARRAY('erp','sap','tally','oracle ebs','dynamics 365 finance','netsuite','odoo')),
  ('SERVER',      'Server',      70, JSON_ARRAY('server','active directory','domain controller','dns server','dhcp','file server','vm','virtual machine','hyper-v','vmware','backup job')),
  ('INTERNET',    'Internet',    80, JSON_ARRAY('internet','browsing','website not loading','slow internet','isp','broadband','no internet')),
  ('NETWORK',     'Network',     90, JSON_ARRAY('network','lan','wifi','wi-fi','wireless','switch','router','firewall','ethernet','ip address','cable')),
  ('HARDWARE',    'Hardware',   100, JSON_ARRAY('laptop','desktop','printer','scanner','monitor','keyboard','mouse','hardware','battery','screen','headset','docking','ups')),
  ('SOFTWARE',    'Software',   110, JSON_ARRAY('software','install','installation','application','license','update','upgrade','excel','word','teams','crash','error message')),
  ('OTHER',       'Other',      999, JSON_ARRAY());

-- Priorities ------------------------------------------------------------------------------
INSERT INTO ticket_priorities (code, name, level, color, is_default) VALUES
  ('CRITICAL', 'Critical', 1, 'red',    0),
  ('HIGH',     'High',     2, 'orange', 0),
  ('MEDIUM',   'Medium',   3, 'yellow', 1),
  ('LOW',      'Low',      4, 'gray',   0);

-- Default business calendar: Monday-Friday 09:00-18:00 Asia/Kolkata ---------------------------
INSERT INTO business_calendars (name, timezone, is_default) VALUES ('Standard (IST)', 'Asia/Kolkata', 1);
SET @cal := LAST_INSERT_ID();
INSERT INTO business_hours (calendar_id, day_of_week, start_time, end_time) VALUES
  (@cal, 1, '09:00:00', '18:00:00'),
  (@cal, 2, '09:00:00', '18:00:00'),
  (@cal, 3, '09:00:00', '18:00:00'),
  (@cal, 4, '09:00:00', '18:00:00'),
  (@cal, 5, '09:00:00', '18:00:00');

-- SLA policies (business minutes; Super Admin can change all values) -------------------------
INSERT INTO sla_policies (priority_id, calendar_id, first_response_minutes, resolution_minutes)
SELECT p.id, @cal, v.fr, v.res
FROM ticket_priorities p
JOIN (
  SELECT 'CRITICAL' AS code,   60 AS fr,  480 AS res UNION ALL
  SELECT 'HIGH',              240,       1440        UNION ALL
  SELECT 'MEDIUM',            480,       2880        UNION ALL
  SELECT 'LOW',              1440,       4320
) v ON v.code = p.code;

-- Default exclusion rules for automated mail, bounces and newsletters ------------------------
INSERT INTO email_filter_rules (mailbox_id, rule_type, pattern, action, description) VALUES
  (NULL, 'SENDER_CONTAINS',  'noreply',                      'EXCLUDE', 'Automated no-reply senders'),
  (NULL, 'SENDER_CONTAINS',  'no-reply',                     'EXCLUDE', 'Automated no-reply senders'),
  (NULL, 'SENDER_CONTAINS',  'donotreply',                   'EXCLUDE', 'Automated do-not-reply senders'),
  (NULL, 'SENDER_CONTAINS',  'do-not-reply',                 'EXCLUDE', 'Automated do-not-reply senders'),
  (NULL, 'SENDER_CONTAINS',  'mailer-daemon',                'EXCLUDE', 'Bounce messages'),
  (NULL, 'SENDER_CONTAINS',  'postmaster',                   'EXCLUDE', 'Bounce messages'),
  (NULL, 'HEADER_PRESENT',   'List-Unsubscribe',             'EXCLUDE', 'Newsletters and mailing lists'),
  (NULL, 'HEADER_PRESENT',   'List-Id',                      'EXCLUDE', 'Mailing lists'),
  (NULL, 'SUBJECT_CONTAINS', 'Automatic reply',              'EXCLUDE', 'Out-of-office auto replies'),
  (NULL, 'SUBJECT_CONTAINS', 'Out of Office',                'EXCLUDE', 'Out-of-office auto replies'),
  (NULL, 'SUBJECT_CONTAINS', 'Undeliverable',                'EXCLUDE', 'Non-delivery reports'),
  (NULL, 'SUBJECT_CONTAINS', 'Delivery Status Notification', 'EXCLUDE', 'Non-delivery reports');

-- Monthly report schedule (disabled until sender and receivers are configured) ----------------
INSERT INTO report_schedules
  (name, report_type, is_enabled, day_of_month, time_of_day, timezone, subject_template, body_template, attachment_format)
VALUES
  ('Monthly IT Support Ticket Report', 'MONTHLY_TICKET', 0, 1, '09:00:00', 'Asia/Kolkata',
   'Monthly IT Support Ticket Report - [Month] [Year]',
   'Dear Team,\n\nPlease find attached the monthly IT Support Ticket Report for [Month] [Year].\n\nThe report contains ticket statistics, pending issues, completed requests, engineer performance, and overall IT support activities.\n\nRegards,\nIT Support Team',
   'BOTH');

-- Application settings -----------------------------------------------------------------------
INSERT INTO application_settings (setting_key, setting_value, description) VALUES
  ('system.setup_completed',        CAST('false' AS JSON),                          'Set true once the first Super Admin exists; the setup endpoint is then disabled'),
  ('system.organization_name',      JSON_QUOTE('NexTicket'),                        'Shown in the UI and report headers'),
  ('system.display_timezone',       JSON_QUOTE('Asia/Kolkata'),                     'Timezone for display and reporting (storage is UTC)'),
  ('tickets.default_priority',      JSON_QUOTE('MEDIUM'),                           'Priority for new tickets'),
  ('tickets.default_category',      JSON_QUOTE('OTHER'),                            'Category when auto-categorisation finds no match'),
  ('tickets.requester_reopen_days', CAST('7' AS JSON),                              'Days after completion a requester may reopen'),
  ('attachments.max_size_mb',       CAST('25' AS JSON),                             'Maximum size per attachment'),
  ('attachments.allowed_extensions', JSON_ARRAY('pdf','png','jpg','jpeg','gif','txt','log','csv','doc','docx','xls','xlsx','ppt','pptx','zip','eml','msg'), 'Upload allow-list'),
  ('security.max_failed_logins',    CAST('5' AS JSON),                              'Failed attempts before lockout'),
  ('security.lockout_minutes',      CAST('15' AS JSON),                             'Lockout duration'),
  ('backups.retention_days',        CAST('30' AS JSON),                             'Days to keep backups'),
  ('backups.schedule_cron',         JSON_QUOTE('0 2 * * *'),                        'Daily backup time (server timezone Asia/Kolkata)');
