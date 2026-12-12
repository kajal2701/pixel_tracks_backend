import { Router } from 'express';
import db from '../db.js';
import { sendTwoFactorOtpEmail } from '../services/emailService.js';
import {
  MAX_OTP_ATTEMPTS,
  OTP_TTL_MS,
  RESEND_COOLDOWN_MS,
  generateOtpCode,
  getAccountConfig,
  getSafeAccount,
  hashOtp,
  isValidUserType,
  maskEmail,
} from '../services/twoFactorService.js';

const router = Router();

const getCooldownRemainingSeconds = (createdAt) => {
  if (!createdAt) return 0;
  const elapsed = Date.now() - new Date(createdAt).getTime();
  if (elapsed < RESEND_COOLDOWN_MS) {
    return Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000);
  }
  return 0;
};

// ── GET /api/two-factor/status?userType=admin|customer&userId=1 ──
router.get('/status', async (req, res) => {
  const { userType, userId } = req.query;

  if (!isValidUserType(userType) || !userId) {
    return res.status(400).json({ message: 'Valid userType and userId are required.' });
  }

  try {
    const account = await getSafeAccount(userType, Number(userId));
    if (!account) {
      return res.status(404).json({ message: 'Account not found.' });
    }

    res.json({
      userType,
      profile: account,
      two_factor_enabled: Boolean(account.two_factor_enabled),
      two_factor_enabled_at: account.two_factor_enabled_at || null,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load 2FA status.', error: err.message });
  }
});

// ── POST /api/two-factor/setup/send-otp ─────────────────────────
// Body: { userType, userId, action: 'enable' | 'disable' }
router.post('/setup/send-otp', async (req, res) => {
  const { userType, userId, action } = req.body;

  if (!isValidUserType(userType) || !userId || !['enable', 'disable'].includes(action)) {
    return res.status(400).json({ message: 'userType, userId, and action (enable|disable) are required.' });
  }

  const purpose = action === 'enable' ? 'enable_2fa' : 'disable_2fa';

  try {
    const account = await getSafeAccount(userType, Number(userId));
    if (!account) {
      return res.status(404).json({ message: 'Account not found.' });
    }
    if (account.status === 'inactive') {
      return res.status(403).json({ message: 'Inactive accounts cannot modify 2FA settings.' });
    }
    if (!account.email || !String(account.email).trim()) {
      return res.status(400).json({ message: 'No email address found on this account. Please add an email first.' });
    }
    if (action === 'enable' && Boolean(account.two_factor_enabled)) {
      return res.status(400).json({ message: 'Two-factor authentication is already enabled.' });
    }
    if (action === 'disable' && !Boolean(account.two_factor_enabled)) {
      return res.status(400).json({ message: 'Two-factor authentication is already disabled.' });
    }

    // Enforce 60s resend cooldown per user + purpose
    const [existingRows] = await db.query(
      'SELECT id, created_at FROM prixel_two_factor_otps WHERE user_type = ? AND user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1',
      [userType, account.id, purpose],
    );
    if (existingRows.length > 0) {
      const waitSeconds = getCooldownRemainingSeconds(existingRows[0].created_at);
      if (waitSeconds > 0) {
        return res.status(429).json({
          message: `Please wait ${waitSeconds}s before requesting another code.`,
          retryAfterSeconds: waitSeconds,
        });
      }
    }

    const otp = generateOtpCode();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);
    const cfg = getAccountConfig(userType);

    await db.query(
      'DELETE FROM prixel_two_factor_otps WHERE user_type = ? AND user_id = ? AND purpose IN (?, ?)',
      [userType, account.id, 'enable_2fa', 'disable_2fa'],
    );

    const [insertRes] = await db.query(
      `INSERT INTO prixel_two_factor_otps (user_type, user_id, purpose, otp_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [userType, account.id, purpose, otpHash, expiresAt],
    );

    try {
      await sendTwoFactorOtpEmail({
        to: account.email,
        contactName: cfg.getDisplayName(account),
        otp,
        purpose,
      });
    } catch (mailErr) {
      await db.query('DELETE FROM prixel_two_factor_otps WHERE id = ?', [insertRes.insertId]);
      throw mailErr;
    }

    res.json({
      message: 'Verification code sent to your email.',
      maskedEmail: maskEmail(account.email),
    });
  } catch (err) {
    console.error('[2FA] setup/send-otp error:', err.message);
    res.status(500).json({ message: 'Failed to send verification code.', error: err.message });
  }
});

// ── POST /api/two-factor/setup/verify-otp ───────────────────────
// Body: { userType, userId, action: 'enable' | 'disable', otp }
router.post('/setup/verify-otp', async (req, res) => {
  const { userType, userId, action, otp } = req.body;

  if (!isValidUserType(userType) || !userId || !['enable', 'disable'].includes(action) || !otp) {
    return res.status(400).json({ message: 'userType, userId, action, and otp are required.' });
  }

  const purpose = action === 'enable' ? 'enable_2fa' : 'disable_2fa';

  try {
    const cfg = getAccountConfig(userType);
    const [otpRows] = await db.query(
      `SELECT * FROM prixel_two_factor_otps
       WHERE user_type = ? AND user_id = ? AND purpose = ?
       ORDER BY created_at DESC LIMIT 1`,
      [userType, Number(userId), purpose],
    );

    if (otpRows.length === 0) {
      return res.status(400).json({ message: 'No verification code found. Please request a new one.' });
    }

    const record = otpRows[0];

    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({ message: 'Too many wrong attempts. Please request a new code.' });
    }

    if (new Date() > new Date(record.expires_at)) {
      return res.status(400).json({ message: 'Verification code has expired. Please request a new one.' });
    }

    if (record.otp_hash !== hashOtp(otp)) {
      await db.query(
        'UPDATE prixel_two_factor_otps SET attempts = attempts + 1 WHERE id = ?',
        [record.id],
      );
      const remaining = MAX_OTP_ATTEMPTS - (record.attempts + 1);
      return res.status(400).json({
        message: `Invalid code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.`,
      });
    }

    const enabledValue = action === 'enable' ? 1 : 0;
    const enabledAtValue = action === 'enable' ? new Date() : null;

    await db.query(
      `UPDATE ${cfg.table} SET two_factor_enabled = ?, two_factor_enabled_at = ? WHERE id = ?`,
      [enabledValue, enabledAtValue, Number(userId)],
    );

    await db.query(
      'DELETE FROM prixel_two_factor_otps WHERE user_type = ? AND user_id = ? AND purpose IN (?, ?)',
      [userType, Number(userId), 'enable_2fa', 'disable_2fa'],
    );

    const updatedAccount = await getSafeAccount(userType, Number(userId));

    res.json({
      message:
        action === 'enable'
          ? 'Two-factor authentication enabled successfully.'
          : 'Two-factor authentication disabled successfully.',
      two_factor_enabled: Boolean(updatedAccount?.two_factor_enabled),
      two_factor_enabled_at: updatedAccount?.two_factor_enabled_at || null,
      [cfg.responseKey]: updatedAccount,
    });
  } catch (err) {
    console.error('[2FA] setup/verify-otp error:', err.message);
    res.status(500).json({ message: 'Failed to verify code.', error: err.message });
  }
});

// ── POST /api/two-factor/login/verify-otp ───────────────────────
// Body: { challengeToken, otp }
router.post('/login/verify-otp', async (req, res) => {
  const { challengeToken, otp } = req.body;

  if (!challengeToken || !otp) {
    return res.status(400).json({ message: 'challengeToken and otp are required.' });
  }

  try {
    const [otpRows] = await db.query(
      `SELECT * FROM prixel_two_factor_otps
       WHERE challenge_token = ? AND purpose = 'login_2fa'
       LIMIT 1`,
      [challengeToken],
    );

    if (otpRows.length === 0) {
      return res.status(400).json({ message: 'Invalid or expired login challenge. Please log in again.' });
    }

    const record = otpRows[0];

    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({ message: 'Too many wrong attempts. Please resend a new code or log in again.' });
    }

    if (new Date() > new Date(record.expires_at)) {
      return res.status(400).json({ message: 'Verification code has expired. Please resend a new code.' });
    }

    if (record.otp_hash !== hashOtp(otp)) {
      await db.query(
        'UPDATE prixel_two_factor_otps SET attempts = attempts + 1 WHERE id = ?',
        [record.id],
      );
      const remaining = MAX_OTP_ATTEMPTS - (record.attempts + 1);
      return res.status(400).json({
        message: `Invalid verification code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.`,
      });
    }

    const account = await getSafeAccount(record.user_type, record.user_id);
    if (!account) {
      return res.status(404).json({ message: 'Account not found.' });
    }
    if (account.status === 'inactive') {
      return res.status(403).json({ message: 'Account is inactive. Please contact support.' });
    }

    await db.query('DELETE FROM prixel_two_factor_otps WHERE id = ?', [record.id]);

    const cfg = getAccountConfig(record.user_type);
    res.json({
      message: 'Login successful',
      userType: record.user_type,
      [cfg.responseKey]: account,
    });
  } catch (err) {
    console.error('[2FA] login/verify-otp error:', err.message);
    res.status(500).json({ message: 'Failed to verify login code.', error: err.message });
  }
});

// ── POST /api/two-factor/login/resend-otp ───────────────────────
// Body: { challengeToken }
router.post('/login/resend-otp', async (req, res) => {
  const { challengeToken } = req.body;

  if (!challengeToken) {
    return res.status(400).json({ message: 'challengeToken is required.' });
  }

  try {
    const [otpRows] = await db.query(
      `SELECT * FROM prixel_two_factor_otps
       WHERE challenge_token = ? AND purpose = 'login_2fa'
       LIMIT 1`,
      [challengeToken],
    );

    if (otpRows.length === 0) {
      return res.status(400).json({ message: 'Login session expired. Please log in again.' });
    }

    const record = otpRows[0];
    const waitSeconds = getCooldownRemainingSeconds(record.created_at);
    if (waitSeconds > 0) {
      return res.status(429).json({
        message: `Please wait ${waitSeconds}s before requesting another code.`,
        retryAfterSeconds: waitSeconds,
      });
    }

    const account = await getSafeAccount(record.user_type, record.user_id);
    if (!account || account.status === 'inactive') {
      return res.status(403).json({ message: 'Account is unavailable or inactive.' });
    }
    if (!account.email) {
      return res.status(400).json({ message: 'No email address configured for this account.' });
    }

    const otp = generateOtpCode();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);
    const now = new Date();
    const cfg = getAccountConfig(record.user_type);

    await db.query(
      `UPDATE prixel_two_factor_otps
       SET otp_hash = ?, expires_at = ?, attempts = 0, created_at = ?
       WHERE id = ?`,
      [otpHash, expiresAt, now, record.id],
    );

    await sendTwoFactorOtpEmail({
      to: account.email,
      contactName: cfg.getDisplayName(account),
      otp,
      purpose: 'login_2fa',
    });

    res.json({
      message: 'A new verification code has been sent to your email.',
      maskedEmail: maskEmail(account.email),
    });
  } catch (err) {
    console.error('[2FA] login/resend-otp error:', err.message);
    res.status(500).json({ message: 'Failed to resend verification code.', error: err.message });
  }
});

export default router;
