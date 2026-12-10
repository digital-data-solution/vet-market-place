// Local testing: the API only (no cron jobs, workers, emails or social posting).
import dotenv from 'dotenv';
dotenv.config();
const { default: app } = await import('../src/app.js');
const { default: connectDB } = await import('../src/config/db.js');
await connectDB();
const port = Number(process.env.LOCAL_PORT || 5055);
app.listen(port, () => console.log(`API only on http://localhost:${port}`));
