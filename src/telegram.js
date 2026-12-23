export function startTelegramWorker(cfg, q, log, fetchImpl = fetch) {
  if (!cfg.telegramToken || !cfg.telegramChat) return async () => {};
  async function deliver() {
    for (const row of await q.dueAlerts(Date.now())) {
      const now = Date.now();
      const lease = now + 60_000;
      if (!await q.claimAlert(row.event_id, now, lease)) continue;
      let next = -1; // Keep the key after delivery for deduplication.
      try {
        const response = await fetchImpl('https://api.telegram.org/bot' + cfg.telegramToken + '/sendMessage', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: cfg.telegramChat, text: row.body }),
          signal: AbortSignal.timeout(5000),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) {
          next = Date.now() + Math.max(60, Number(result.parameters?.retry_after) || 0) * 1000;
        }
      } catch {
        next = Date.now() + 60_000;
      }
      if (next >= 0) log.warn('Telegram delivery failed; retry scheduled');
      await q.finishAlert(row.event_id, lease, next);
    }
  }
  let pending;
  function tick() {
    pending ??= deliver().catch(() => log.warn('Telegram queue unavailable')).finally(() => { pending = undefined; });
  }
  const timer = setInterval(tick, 5000);
  timer.unref();
  tick();
  return async () => { clearInterval(timer); await pending; };
}
