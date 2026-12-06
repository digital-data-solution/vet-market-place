import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Must run before any other imports that read process.env
dotenv.config({ path: path.join(__dirname, '../.env') });

// Dynamic imports so all modules read env vars after dotenv.config()
const { default: app }                       = await import('./app.js');
const { default: connectDB }                 = await import('./config/db.js');
const { connectRedis }                       = await import('./lib/redis.js');
const { default: startLicenseCheckJob }      = await import('./jobs/licenseCron.js');
const { default: startSubscriptionJobs }     = await import('./jobs/subscriptionReminders.js');
const { default: startAutoRenewJob }         = await import('./jobs/autoRenewSubscriptions.js');
const { default: startProfessionalJobs }     = await import('./jobs/professionalJobs.js');
const { default: startWeeklyDigestJob }      = await import('./jobs/weeklyDigest.js');
const { default: startReEngagementJob }      = await import('./jobs/reEngagement.js');
const { default: startAbandonedSubJob }      = await import('./jobs/abandonedSub.js');
const { default: startWalletJobs }           = await import('./jobs/walletJobs.js');
const { default: startMarketingCampaignJobs } = await import('./jobs/marketingCampaigns.js');
const { default: startPracticeReminderJob }   = await import('./jobs/practiceReminders.js');
const { default: startMarketJobs }            = await import('./jobs/marketJobs.js');
const { default: startMediaCleanupJob }       = await import('./jobs/mediaCleanup.js');
const { default: startAdminNotificationDispatchJob } = await import('./jobs/adminNotificationDispatch.js');
const { default: startEmailQueueWorker }      = await import('./jobs/emailQueueWorker.js');
const { default: startSocialPostingJobs }     = await import('./jobs/socialPostingJobs.js');

// Start services
await connectDB();
connectRedis();

// One-shot migration: remove null-URL mediaImages entries left by the old cloudinaryHelper bug
(async () => {
  try {
    const { default: User } = await import('./models/User.js');
    const result = await User.updateMany(
      { 'mediaImages.url': { $in: [null, ''] } },
      { $pull: { mediaImages: { url: { $in: [null, ''] } } } },
    );
    if (result.modifiedCount > 0) {
      console.log(`🧹 Cleaned null-URL mediaImages from ${result.modifiedCount} user(s)`);
    }
  } catch (e) {
    console.warn('Migration warning (non-fatal):', e.message);
  }
})();
startLicenseCheckJob();
startSubscriptionJobs();
startAutoRenewJob();
startProfessionalJobs();
startWeeklyDigestJob();
startReEngagementJob();
startAbandonedSubJob();
startWalletJobs();
startMarketingCampaignJobs();
startPracticeReminderJob();
startMarketJobs();
startMediaCleanupJob();
startAdminNotificationDispatchJob();
startEmailQueueWorker();
startSocialPostingJobs();
// ZATCA: re-send any invoice not yet reported (must reach ZATCA within 24 h).
{
  const { retryPending } = await import('./lib/zatca/device.js');
  const { default: SaleM } = await import('./models/Sale.js');
  const { default: CNM } = await import('./models/CreditNote.js');
  setInterval(() => retryPending([SaleM, CNM]).catch(() => {}), 5 * 60 * 1000).unref?.();
}

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received — closing server');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('SIGINT received — closing server');
  process.exit(0);
});