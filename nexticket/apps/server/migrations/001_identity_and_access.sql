-- 001: Identity, RBAC, sessions and login tracking.
-- All DATETIME columns hold UTC. The application pins every connection to time_zone '+00:00'.

CREATE TABLE departments (
  id            INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  name          VARCHAR(120)     NOT NULL,
  code          VARCHAR(40)      NULL,
  is_active     TINYINT(1)       NOT NULL DEFAULT 1,
  created_at    DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_departments_name (name),
  UNIQUE KEY uq_departments_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE roles (
  id            SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code          VARCHAR(40)       NOT NULL,
  name          VARCHAR(80)       NOT NULL,
  description   VARCHAR(255)      NULL,
  is_system     TINYINT(1)        NOT NULL DEFAULT 0 COMMENT 'System roles cannot be deleted',
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_roles_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE permissions (
  id            SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code          VARCHAR(80)       NOT NULL,
  module        VARCHAR(40)       NOT NULL,
  description   VARCHAR(255)      NOT NULL,
  created_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_permissions_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE role_permissions (
  role_id       SMALLINT UNSIGNED NOT NULL,
  permission_id SMALLINT UNSIGNED NOT NULL,
  granted_at    DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (role_id, permission_id),
  KEY ix_role_permissions_permission (permission_id),
  CONSTRAINT fk_role_permissions_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE,
  CONSTRAINT fk_role_permissions_permission FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE users (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  full_name             VARCHAR(150)    NOT NULL,
  email                 VARCHAR(254)    NOT NULL,
  username              VARCHAR(64)     NOT NULL,
  password_hash         VARCHAR(255)    NULL COMMENT 'Argon2id hash; NULL while an invitation is pending',
  department_id         INT UNSIGNED    NULL,
  designation           VARCHAR(120)    NULL,
  phone                 VARCHAR(40)     NULL,
  status                ENUM('ACTIVE','INACTIVE','LOCKED','INVITED') NOT NULL DEFAULT 'ACTIVE',
  is_protected          TINYINT(1)      NOT NULL DEFAULT 0 COMMENT 'Initial Super Admin: cannot be deleted, deactivated or demoted',
  must_change_password  TINYINT(1)      NOT NULL DEFAULT 0,
  failed_login_count    SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  locked_until          DATETIME(3)     NULL,
  last_login_at         DATETIME(3)     NULL,
  password_changed_at   DATETIME(3)     NULL,
  created_by            BIGINT UNSIGNED NULL,
  created_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at            DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at            DATETIME(3)     NULL COMMENT 'Soft delete; history keeps referencing the row',
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email),
  UNIQUE KEY uq_users_username (username),
  KEY ix_users_department (department_id),
  KEY ix_users_status (status),
  CONSTRAINT fk_users_department FOREIGN KEY (department_id) REFERENCES departments (id) ON DELETE SET NULL,
  CONSTRAINT fk_users_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE user_roles (
  user_id       BIGINT UNSIGNED   NOT NULL,
  role_id       SMALLINT UNSIGNED NOT NULL,
  assigned_by   BIGINT UNSIGNED   NULL,
  assigned_at   DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, role_id),
  KEY ix_user_roles_role (role_id),
  CONSTRAINT fk_user_roles_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_user_roles_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE RESTRICT,
  CONSTRAINT fk_user_roles_assigned_by FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE user_sessions (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id             BIGINT UNSIGNED NOT NULL,
  family_id           CHAR(36)        NOT NULL COMMENT 'Refresh-token rotation family; reuse of a rotated token revokes the family',
  refresh_token_hash  CHAR(64)        NOT NULL COMMENT 'SHA-256 of the opaque refresh token',
  client_type         ENUM('DESKTOP','WEB') NOT NULL DEFAULT 'DESKTOP',
  user_agent          VARCHAR(255)    NULL,
  ip_address          VARCHAR(45)     NULL,
  created_at          DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_used_at        DATETIME(3)     NULL,
  expires_at          DATETIME(3)     NOT NULL,
  revoked_at          DATETIME(3)     NULL,
  revoked_reason      VARCHAR(60)     NULL,
  replaced_by_id      BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_user_sessions_token (refresh_token_hash),
  KEY ix_user_sessions_user (user_id, revoked_at),
  KEY ix_user_sessions_family (family_id),
  KEY ix_user_sessions_expires (expires_at),
  CONSTRAINT fk_user_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_user_sessions_replaced FOREIGN KEY (replaced_by_id) REFERENCES user_sessions (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE login_history (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id             BIGINT UNSIGNED NULL,
  login_identifier    VARCHAR(254)    NOT NULL COMMENT 'Username or email as typed',
  success             TINYINT(1)      NOT NULL,
  failure_reason      VARCHAR(60)     NULL,
  ip_address          VARCHAR(45)     NULL,
  user_agent          VARCHAR(255)    NULL,
  client_type         ENUM('DESKTOP','WEB') NULL,
  created_at          DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY ix_login_history_user (user_id, created_at),
  KEY ix_login_history_created (created_at),
  CONSTRAINT fk_login_history_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE password_reset_tokens (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id       BIGINT UNSIGNED NOT NULL,
  token_hash    CHAR(64)        NOT NULL COMMENT 'SHA-256 of the one-time token; the token itself is never stored',
  purpose       ENUM('RESET','INVITE') NOT NULL DEFAULT 'RESET',
  created_by    BIGINT UNSIGNED NULL COMMENT 'Admin who issued it, NULL for self-service',
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at    DATETIME(3)     NOT NULL,
  used_at       DATETIME(3)     NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_password_reset_tokens_hash (token_hash),
  KEY ix_password_reset_tokens_user (user_id),
  CONSTRAINT fk_password_reset_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_password_reset_tokens_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
