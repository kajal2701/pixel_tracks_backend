import crypto from 'crypto';
import db from '../db.js';
import { sendTwoFactorOtpEmail } from './emailService.js';

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_OTP_ATTEMPTS = 5;
export const RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds

const ACCOUNT_CONFIG = {
  admin: {
    table: 'prixel_admin_users',
    responseKey: 'admin',
    safeFields:
      'id, username, email, role, quick_access, status, two_factor_enabled, two_factor_enabled_at, created_at, updated_at',
    getDisplayName: (row) => row.username || 'Admin User',
  },
  customer: {
    table: 'prixel_customers',
    responseKey: 'customer',
    safeFields:
      'id, customer_number, company_name, contact_name, email, phone, status, channel_pricing, delivery_address, two_factor_enabled, two_factor_enabled_at, created_at, updated_at',
    getDisplayName: (row) => row.contact_name || row.company_name || 'Customer',
  },
};

export const isValidUserType = (userType) =>
  userType === 'admin' || userType === 'customer';

export const hashOtp = (otp) =>
  crypto.createHash('sha256').update(String(otp).trim()).digest('hex');

export const generateOtpCode = () =>
  crypto.randomInt(100000, 999999).toString();

export const maskEmail = (email) => {
  if (!email || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local[0]}${'*'.repeat(Math.min(local.length - 2, 4))}${local[local.length - 1]}@${domain}`;
};

export const sanitizeCustomerRow = (row) => {
  if (!row) return row;
  const copy = { ...row };
  if (copy.channel_pricing && typeof copy.channel_pricing === 'string') {
    try {
      copy.channel_pricing = JSON.parse(copy.channel_pricing);
    } catch {
      // keep raw value if not valid JSON
    }
  }
  return copy;
};

/**
 * Fetches safe account profile (never includes password or access_code).
 */
export const getSafeAccount = async (userType, userId) => {
  const cfg = ACCOUNT_CONFIG[userType];
  if (!cfg) return null;

  const [rows] = await db.query(
    `SELECT ${cfg.safeFields} FROM ${cfg.table} WHERE id = ?`,
    [userId],
  );
  if (rows.length === 0) return null;

  const account = userType === 'customer' ? sanitizeCustomerRow(rows[0]) : rows[0];
  return account;
};

export const getAccountConfig = (userType) => ACCOUNT_CONFIG[userType] || null;

/**
 * Creates a login 2FA OTP + challengeToken and emails the code to the user/customer.
 */
export const createLoginTwoFactorChallenge = async ({ userType, account }) => {
  const cfg = ACCOUNT_CONFIG[userType];
  if (!cfg) {
    const err = new Error('Invalid user type.');
    err.status = 400;
    throw err;
  }

  if (!account.email || !String(account.email).trim()) {
    const err = new Error('No email address is configured for two-factor authentication. Please contact support.');
    err.status = 400;
    throw err;
  }

  const otp = generateOtpCode();
  const otpHash = hashOtp(otp);
  const challengeToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  // Clear previous pending login 2FA challenges for this account
  await db.query(
    'DELETE FROM prixel_two_factor_otps WHERE user_type = ? AND user_id = ? AND purpose = ?',
    [userType, account.id, 'login_2fa'],
  );

  const [insertRes] = await db.query(
    `INSERT INTO prixel_two_factor_otps
       (user_type, user_id, purpose, otp_hash, challenge_token, expires_at)
     VALUES (?, ?, 'login_2fa', ?, ?, ?)`,
    [userType, account.id, otpHash, challengeToken, expiresAt],
  );

  try {
    await sendTwoFactorOtpEmail({
      to: account.email,
      contactName: cfg.getDisplayName(account),
      otp,
      purpose: 'login_2fa',
    });
  } catch (mailErr) {
    await db.query('DELETE FROM prixel_two_factor_otps WHERE id = ?', [insertRes.insertId]);
    throw mailErr;
  }

  return {
    challengeToken,
    maskedEmail: maskEmail(account.email),
  };
};
