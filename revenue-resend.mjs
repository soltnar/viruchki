import fs from 'node:fs';
export function createResendJobs({ file, refresh, recipients, send }) {
  let job;
  const persist = () => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(job, null, 2), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file); };
  try { job = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const active = () => job && ['refreshing', 'sending'].includes(job.status);
  if (active()) { job.status = 'interrupted'; job.error = 'Сервер перезапускался. Проверьте журнал отправок перед повтором.'; persist(); }
  const status = () => job || null;
  async function execute() {
    try {
      job.updatedRows = await refresh(job.date);
      const ids = recipients(); job.total = ids.length; job.status = 'sending'; persist();
      for (const id of ids) {
        job.deliveries[id] = 'sending'; persist();
        try { job.deliveries[id] = await send(id, job.date) === false ? 'skipped' : 'sent'; }
        catch { job.deliveries[id] = 'review'; }
        persist();
      }
      job.status = Object.values(job.deliveries).includes('review') ? 'partial' : 'completed';
    } catch (e) { job.status = 'error'; job.error = e.message; }
    job.finishedAt = new Date().toISOString(); persist();
  }
  const start = (date, requestId) => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(Date.parse(date)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date || date >= today) throw Object.assign(new Error('Выберите прошедшую дату'), { status: 400 });
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(requestId || '')) throw Object.assign(new Error('Некорректный идентификатор запроса'), { status: 400 });
    if (job?.requestId === requestId) return status();
    if (active()) throw Object.assign(new Error('Предыдущая отправка ещё выполняется'), { status: 409 });
    job = { requestId, date, status: 'refreshing', startedAt: new Date().toISOString(), deliveries: {}, total: 0 };
    persist(); setTimeout(() => execute().catch(console.error), 0); return status();
  };
  return { start, status };
}

export async function refreshForResend({ date, supabaseUrl, serviceKey, backupDirectory }) {
  const headers = { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
  const url = `${supabaseUrl}/rest/v1/revenue_entries?sale_date=eq.${date}`;
  const before = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!before.ok) throw new Error('Не удалось сохранить предыдущие данные');
  const original = await before.json();
  fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${backupDirectory}/${date}-${Date.now()}.json`, JSON.stringify(original), { mode: 0o600 });
  const response = await fetch(`${supabaseUrl}/functions/v1/revenue-snapshot`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ date }), signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error('Saby не подтвердил свежие данные. Отчёты не отправлены.');
  const { rows } = await response.json();
  if (!Array.isArray(rows) || !rows.length || rows.length < original.length * 0.8 ||
    new Set(rows.map(r => r.warehouse_id)).size !== rows.length || rows.some(r => r.sale_date !== date || !r.warehouse_id || !r.restaurant || !Number.isFinite(r.revenue))) throw new Error('Неполный отчёт Saby. Отправка отменена.');
  if (original.some(a => !rows.some(r => String(r.warehouse_id) === String(a.warehouse_id)) && Number(a.revenue) !== 0)) throw new Error('В Saby отсутствуют ранее учтённые склады. Нужна проверка.');
  const write = await fetch(`${supabaseUrl}/rest/v1/revenue_entries?on_conflict=sale_date,warehouse_id`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify(rows), signal: AbortSignal.timeout(30_000),
  });
  if (!write.ok) throw new Error('Ошибка записи данных. Отчёты не отправлены.');
  const read = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!read.ok) throw new Error('Ошибка проверки записи. Отчёты не отправлены.');
  const stored = await read.json();
  if (rows.some(r => !stored.some(a => String(a.warehouse_id) === String(r.warehouse_id) && Math.round(Number(a.revenue) * 100) === Math.round(r.revenue * 100)))) throw new Error('Данные после записи не совпали. Отчёты не отправлены.');
  return rows.length;
}
