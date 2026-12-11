import { query } from '../../db.js';
import { getSetting } from '../../services/settings-service.js';
import { sendWhatsAppMessage, whatsappStatus } from './client.js';
let running = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function processWhatsAppQueue() {
  if (running || whatsappStatus().status !== 'ready' || process.env.WHATSAPP_AUTO_SEND !== 'true') return { processed: 0, skipped: true };
  const config = await getSetting('whatsapp_publishing', null) || await getSetting('publishing', { autoPublish: false });
  const autoEnabled = config.enabled ?? config.autoPublish ?? false;
  if (!autoEnabled) return { processed: 0, skipped: true };
  running = true;
  let processed = 0;
  try {
    const jobs = await query(`SELECT p.id,p.message,g.external_group_id FROM publications p JOIN publication_groups g ON g.id=p.group_id WHERE p.status='queued' AND g.platform='whatsapp' AND g.active=true ORDER BY p.created_at ASC LIMIT 5`);
    for (const job of jobs.rows) {
      const claimed = await query("UPDATE publications SET status='sending',error=NULL WHERE id=$1 AND status='queued' RETURNING id", [job.id]);
      if (!claimed.rowCount) continue;
      try {
        const result = await sendWhatsAppMessage(job.external_group_id, job.message);
        await query("UPDATE publications SET status='published',provider_message_id=$2,published_at=NOW(),error=NULL WHERE id=$1", [job.id, result.id]);
      } catch (e) {
        await query("UPDATE publications SET status='failed',error=$2 WHERE id=$1", [job.id, e.message]);
      }
      processed++;
      await sleep(Number(process.env.WHATSAPP_SEND_DELAY_MS || 15000));
    }
    return { processed };
  } finally { running = false; }
}
