import fs from "node:fs";
import path from "node:path";

const supabaseUrl = required("SUPABASE_URL").replace(/\/$/, "");
const serviceKey = required("SUPABASE_SERVICE_ROLE_KEY");
const cronSecret = required("CRON_SECRET");
const revenueApiUrl =
  process.env.REVENUE_API_URL || `${supabaseUrl}/functions/v1/revenue-api`;
const stateFile = path.join(process.cwd(), ".last-revenue-refresh.json");

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`Не задана переменная ${name}`);
  return value;
}

function moscowDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const date = new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

const date = process.argv[2] || moscowDate(-1);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Некорректная дата");

try {
  const current = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  if (current.date === date && Number(current.updatedRows) > 0) {
    console.log(`Данные за ${date} уже обновлены: ${current.updatedRows} строк.`);
    process.exit(0);
  }
} catch {
  // Первое обновление на сервере.
}

let lastError;
for (let attempt = 1; attempt <= 4; attempt += 1) {
  try {
    const response = await fetch(revenueApiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cron-secret": cronSecret,
        apikey: serviceKey,
        authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ from: date, to: date }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    const updatedRows = Number(body.updatedRows) || 0;
    if (!updatedRows) throw new Error("Saby вернул 0 строк");
    const state = {
      date,
      updatedRows,
      completedAt: new Date().toISOString(),
      source: "vps-timer",
    };
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    console.log(`Обновлено ${updatedRows} строк за ${date}.`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    console.error(`Попытка ${attempt}/4: ${error instanceof Error ? error.message : error}`);
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
}

throw lastError || new Error("Обновление не выполнено");
