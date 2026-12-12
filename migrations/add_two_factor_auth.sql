-- Add 2FA columns to admin users and customers, and create OTP challenge table

ALTER TABLE prixel_admin_users
  ADD COLUMN two_factor_enabled TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN two_factor_enabled_at DATETIME NULL DEFAULT NULL;

ALTER TABLE prixel_customers
  ADD COLUMN two_factor_enabled TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN two_factor_enabled_at DATETIME NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS prixel_two_factor_otps (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  user_type       ENUM('admin', 'customer') NOT NULL,
  user_id         INT NOT NULL,
  purpose         ENUM('enable_2fa', 'disable_2fa', 'login_2fa') NOT NULL,
  otp_hash        VARCHAR(64) NOT NULL,
  challenge_token VARCHAR(64) NULL DEFAULT NULL,
  expires_at      DATETIME NOT NULL,
  attempts        INT NOT NULL DEFAULT 0,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_2fa_user_purpose (user_type, user_id, purpose),
  UNIQUE INDEX idx_2fa_challenge (challenge_token)
);
