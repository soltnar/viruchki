import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import PDFDocument from "pdfkit";
import { createResendJobs, refreshForResend } from './revenue-resend.mjs';
import { startSettingsServer, migrateTelegramSettings, migrateGagarinaAccess, closedSalesAccess, disabledMailing } from "./telegram-settings-server.mjs";

const token = required("TELEGRAM_BOT_TOKEN");
const supabaseUrl = required("SUPABASE_URL").replace(/\/$/, "");
const serviceKey = required("SUPABASE_SERVICE_ROLE_KEY");
const revenueApiUrl =
  process.env.REVENUE_API_URL || `${supabaseUrl}/functions/v1/revenue-api`;
const cronSecret = process.env.CRON_SECRET || "";
const configuredAllowedUsers = new Set(
  required("TELEGRAM_ALLOWED_USER_IDS")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter(Number.isSafeInteger),
);
const adminUsers = new Set(
  String(process.env.TELEGRAM_ADMIN_USER_IDS || [...configuredAllowedUsers][0] || "")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter(Number.isSafeInteger),
);
const allowedUsers = new Set([...configuredAllowedUsers, ...adminUsers]);
const autoReportEnabled = /^true$/i.test(process.env.AUTO_REPORT_ENABLED || "true");
const autoReportTime = process.env.AUTO_REPORT_TIME || "09:00";
const timeZone = process.env.TZ || "Europe/Moscow";
const fontPath = findFont();
const apiBase = `https://api.telegram.org/bot${token}`;
const telegramGateway = process.env.TELEGRAM_API_GATEWAY_URL || '';
const telegramUrl = (method) => telegramGateway ? `${telegramGateway}?method=${method}` : `${apiBase}/${method}`;
const telegramHeaders = () => telegramGateway ? { apikey: serviceKey, authorization: `Bearer ${serviceKey}` } : {};
const sessions = new Map();
const stateFile = path.join(process.cwd(), ".telegram-bot-state.json");
const accessFile = path.join(process.cwd(), ".telegram-access.json");
const refreshStateFile = path.join(process.cwd(), ".last-revenue-refresh.json");
const settingsAppUrl = "https://soltnar.github.io/viruchki/?section=settings";
const weatherCache = new Map();
const WEATHER_LOCATIONS = {
  nn: { short: "НН", latitude: 56.3269, longitude: 44.0059 },
  dzer: { short: "Дз", latitude: 56.2441, longitude: 43.463 },
};
const DZER_GROUP_PATTERNS = ["циолковского 19а", "каспарус", "ударник", "ленина 64"];
let offset = 0;
let stopping = false;
const EXCLUDED_WAREHOUSES = [
  "Онлайн оплата, СБП",
  "Основной склад",
  "БУРГЕР БИК ООО Чайка",
  "Бургер Бик",
  "Фабрика разделка",
  "Шале №15",
  "Совнаркомовская 13",
  "НТО ООО Приспех пр-кт Гагарина, д. 35",
  "Юность ул. Зеленский Съезд, д. 8/10",
  "ИП Амельченко Евгений Андреевич",
  "Фудтрак Амельченко пл. Маркина, д. 12А",
  "Фабрика кондитерка",
  "ул. Большая Покровская, д. 13",
  'Швейцария БИК "ПРИСПЕХ"',
  "Фабрика пекарня",
  '?ООО "ВЕНУСТО"11',
  "ул. Рождественская, д. 41/6",
  "?ИП Ильин Александр Юрьевич",
].map(normalizeNameKey);

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`Не задана переменная ${name}`);
  return value;
}

function findFont() {
  const candidates = [
    process.env.PDF_FONT_PATH,
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("Не найден PDF-шрифт с поддержкой кириллицы (PDF_FONT_PATH)");
  return found;
}

async function telegram(method, payload = {}) {
  const response = await fetch(telegramUrl(method), {
    method: "POST",
    headers: { ...telegramHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  if (!body.ok) throw new Error(`Telegram ${method}: ${body.description || response.status}`);
  return body.result;
}

async function sendDocument(chatId, bytes, filename, caption) {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("caption", caption);
  form.set("document", new Blob([bytes], { type: "application/pdf" }), filename);
  const response = await fetch(telegramUrl('sendDocument'), { method: "POST", headers: telegramHeaders(), body: form });
  const body = await response.json();
  if (!body.ok) throw new Error(`Telegram sendDocument: ${body.description || response.status}`);
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function moscowToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`);
}

function addDays(iso, days) {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDate(date);
}

function periodPreset(kind) {
  const today = moscowToday();
  const todayIso = isoDate(today);
  if (kind === "today") return { from: todayIso, to: todayIso, label: "Сегодня" };
  if (kind === "yesterday") {
    const date = addDays(todayIso, -1);
    return { from: date, to: date, label: "Вчера" };
  }
  const mondayOffset = (today.getUTCDay() + 6) % 7;
  if (kind === "week") {
    return { from: addDays(todayIso, -mondayOffset), to: todayIso, label: "Текущая неделя" };
  }
  if (kind === "prev_week") {
    const to = addDays(todayIso, -mondayOffset - 1);
    return { from: addDays(to, -6), to, label: "Прошлая неделя" };
  }
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  if (kind === "year") {
    return {
      from: isoDate(new Date(Date.UTC(year, 0, 1, 12))),
      to: todayIso,
      label: "Текущий год",
    };
  }
  if (kind === "month") {
    return {
      from: isoDate(new Date(Date.UTC(year, month, 1, 12))),
      to: todayIso,
      label: "Текущий месяц",
    };
  }
  const from = isoDate(new Date(Date.UTC(year, month - 1, 1, 12)));
  const to = isoDate(new Date(Date.UTC(year, month, 0, 12)));
  return { from, to, label: "Прошлый месяц" };
}

function previousPeriod(period) {
  const [fromYear, fromMonth, fromDay] = period.from.split("-").map(Number);
  const [toYear, toMonth] = period.to.split("-").map(Number);
  const monthEnd = isoDate(new Date(Date.UTC(fromYear, fromMonth, 0, 12)));
  const isFullCalendarMonth =
    fromDay === 1 &&
    fromYear === toYear &&
    fromMonth === toMonth &&
    period.to === monthEnd;
  if (isFullCalendarMonth) {
    const previousMonthEnd = addDays(period.from, -1);
    const [year, month] = previousMonthEnd.split("-").map(Number);
    return {
      from: isoDate(new Date(Date.UTC(year, month - 1, 1, 12))),
      to: previousMonthEnd,
    };
  }
  const days = Math.round(
    (new Date(`${period.to}T12:00:00Z`) - new Date(`${period.from}T12:00:00Z`)) / 86_400_000,
  ) + 1;
  const to = addDays(period.from, -1);
  return { from: addDays(to, -(days - 1)), to };
}

function previousYearPeriod(period) {
  const shift = (iso) => {
    const [year, month, day] = iso.split("-").map(Number);
    const targetYear = year - 1;
    const lastDay = new Date(Date.UTC(targetYear, month, 0, 12)).getUTCDate();
    return isoDate(new Date(Date.UTC(targetYear, month - 1, Math.min(day, lastDay), 12)));
  };
  return { from: shift(period.from), to: shift(period.to) };
}

function comparisonPeriod(period, mode = "previous") {
  return mode === "year" ? previousYearPeriod(period) : previousPeriod(period);
}

function comparisonModeLabel(mode) {
  return mode === "year" ? "прошлый год" : "предыдущий период";
}

async function databaseRows(from, to) {
  const rows = [];
  for (let offsetValue = 0; ; offsetValue += 1000) {
    const query = new URLSearchParams({
      select: "sale_date,warehouse_id,restaurant,revenue,quantity,returns",
      sale_date: `gte.${from}`,
      order: "sale_date.asc",
      offset: String(offsetValue),
      limit: "1000",
    });
    const url = `${supabaseUrl}/rest/v1/revenue_entries?${query}&sale_date=lte.${to}`;
    const response = await fetch(url, {
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
    });
    if (!response.ok) throw new Error(`Supabase: ошибка чтения ${response.status}`);
    const page = await response.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows
    .map((row) => {
      const warehouse = String(row.restaurant || "").trim();
      return {
        date: row.sale_date,
        restaurant: splitRestaurantName(warehouse),
        warehouse,
        warehouseId: String(row.warehouse_id),
        kind: warehouseKind(warehouse),
        revenue: Number(row.revenue) || 0,
        returns: Number(row.returns) || 0,
      };
    })
    .filter((row) => row.warehouse && !isExcludedWarehouse(row.warehouse));
}

function aggregate(rows, selectedRestaurant = null, selectedKind = "all") {
  const filtered = rows.filter((row) => {
    if (selectedRestaurant && row.restaurant !== selectedRestaurant) return false;
    if (selectedKind !== "all" && row.kind !== selectedKind) return false;
    return true;
  });
  const restaurants = new Map();
  for (const row of filtered) {
    const key = selectedRestaurant ? row.warehouse : row.restaurant;
    const item = restaurants.get(key) || { revenue: 0, returns: 0 };
    item.revenue += row.revenue;
    item.returns += row.returns;
    restaurants.set(key, item);
  }
  return {
    total: [...restaurants.values()].reduce((sum, item) => sum + item.revenue, 0),
    returns: [...restaurants.values()].reduce((sum, item) => sum + item.returns, 0),
    restaurants: [...restaurants.entries()]
      .map(([name, values]) => ({ name, ...values }))
      .sort((a, b) => b.revenue - a.revenue),
  };
}

const money = (value) =>
  new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Number(value) || 0) + " руб.";

function percent(current, previous) {
  if (!previous) return current ? "нет базы сравнения" : "0%";
  const value = ((current - previous) / Math.abs(previous)) * 100;
  return `${value >= 0 ? "+" : ""}${value.toFixed(1).replace(".", ",")}%`;
}

async function reportData(
  period,
  restaurant,
  kind = "all",
  excludedRestaurants = [],
  comparisonMode = "previous",
  userId,
) {
  const comparison = comparisonPeriod(period, comparisonMode);
  const [loadedCurrentRows, loadedPreviousRows, weather] = await Promise.all([
    databaseRows(period.from, period.to),
    databaseRows(comparison.from, comparison.to),
    weatherSummary(period, restaurant).catch((error) => {
      console.error("Погода недоступна:", error.message);
      return "";
    }),
  ]);
  const excluded = new Set(excludedRestaurants);
  const permitted = (row) => canViewRow(userId, row) && !excluded.has(row.restaurant);
  const currentRows = loadedCurrentRows.filter(permitted);
  const previousRows = loadedPreviousRows.filter(permitted);
  return {
    period,
    comparison,
    restaurant,
    kind,
    comparisonMode,
    weather,
    current: aggregate(currentRows, restaurant, kind),
    previous: aggregate(previousRows, restaurant, kind),
  };
}

function weatherCityForRestaurant(restaurant) {
  if (!restaurant) return null;
  const key = normalizeNameKey(restaurant);
  return DZER_GROUP_PATTERNS.some((pattern) => key.includes(pattern)) ? "dzer" : "nn";
}

function weatherEmoji(code) {
  if (code === 0) return "☀️";
  if ([1, 2].includes(code)) return "🌤";
  if (code === 3) return "☁️";
  if ([45, 48].includes(code)) return "🌫";
  if ([51, 53, 55, 56, 57].includes(code)) return "🌦";
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "🌧";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "🌨";
  if ([95, 96, 99].includes(code)) return "⛈";
  return "🌡";
}

function weatherDescription(code) {
  if (code === 0) return "ясно";
  if (code === 1) return "преимущественно ясно";
  if (code === 2) return "переменная облачность";
  if (code === 3) return "облачно";
  if ([45, 48].includes(code)) return "туман";
  if ([51, 53, 55, 56, 57].includes(code)) return "морось";
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "дождь";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "снег";
  if ([95, 96, 99].includes(code)) return "гроза";
  return "погодные данные";
}

function pdfWeatherIconType(weather) {
  const value = String(weather || "").toLowerCase();
  if (value.includes("гроза")) return "storm";
  if (value.includes("снег")) return "snow";
  if (value.includes("дожд") || value.includes("морось")) return "rain";
  if (value.includes("туман")) return "fog";
  if (value.includes("переменная") || value.includes("преимущественно ясно")) return "partly";
  if (value.includes("облачно")) return "cloud";
  if (value.includes("ясно")) return "sun";
  return "partly";
}

function drawPdfWeatherIcon(doc, x, y, type) {
  const cloud = (fill = "#ffffff") => {
    doc.circle(x + 10, y + 3, 6).fill(fill);
    doc.circle(x + 17, y + 1, 8).fill(fill);
    doc.circle(x + 24, y + 4, 6).fill(fill);
    doc.roundedRect(x + 7, y + 3, 22, 7, 3).fill(fill);
  };
  const sun = () => {
    doc.circle(x + 12, y, 7).fill("#f4b942");
    doc.lineWidth(1).strokeColor("#e9a735");
    for (const [dx1, dy1, dx2, dy2] of [
      [12, -11, 12, -8], [12, 8, 12, 11], [1, 0, 4, 0], [20, 0, 23, 0],
      [4, -8, 6, -6], [18, 6, 20, 8], [4, 8, 6, 6], [18, -6, 20, -8],
    ]) doc.moveTo(x + dx1, y + dy1).lineTo(x + dx2, y + dy2).stroke();
  };
  doc.save();
  if (type === "sun") {
    sun();
  } else if (type === "fog") {
    cloud("#b8c7cf");
    doc.lineWidth(1.5).strokeColor("#78909c");
    for (const offset of [14, 19, 24]) {
      doc.moveTo(x + 6, y + offset).lineTo(x + 30, y + offset).stroke();
    }
  } else {
    if (type === "partly") sun();
    cloud(type === "partly" ? "#ffffff" : "#b8c7cf");
    if (type === "rain") {
      doc.lineWidth(1.5).strokeColor("#4b9ac4");
      for (const offset of [10, 18, 26]) {
        doc.moveTo(x + offset, y + 14).lineTo(x + offset - 2, y + 19).stroke();
      }
    } else if (type === "snow") {
      doc.fillColor("#6da9c8");
      for (const offset of [10, 18, 26]) doc.circle(x + offset, y + 17, 1.5).fill();
    } else if (type === "storm") {
      doc.path(`M ${x + 17} ${y + 11} L ${x + 12} ${y + 20} L ${x + 18} ${y + 19} L ${x + 14} ${y + 27} L ${x + 25} ${y + 16} L ${x + 19} ${y + 17} Z`)
        .fill("#e9a735");
    }
  }
  doc.restore();
}

async function weatherForCity(city, period) {
  const cacheKey = `${city}:${period.from}:${period.to}`;
  if (weatherCache.has(cacheKey)) return weatherCache.get(cacheKey);
  const location = WEATHER_LOCATIONS[city];
  const params = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    start_date: period.from,
    end_date: period.to,
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum",
    timezone: timeZone,
  });
  let lastError;
  for (const endpoint of [
    "https://api.open-meteo.com/v1/forecast",
    "https://archive-api.open-meteo.com/v1/archive",
    "https://historical-forecast-api.open-meteo.com/v1/forecast",
  ]) {
    try {
      const response = await fetch(`${endpoint}?${params}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const daily = (await response.json()).daily;
      if (!daily?.time?.length) throw new Error("нет погодных данных");
      const values = daily.time.map((_, index) => ({
        code: Number(daily.weather_code?.[index]) || 0,
        temp:
          ((Number(daily.temperature_2m_max?.[index]) || 0) +
            (Number(daily.temperature_2m_min?.[index]) || 0)) /
          2,
        precip: Number(daily.precipitation_sum?.[index]) || 0,
      }));
      const result = {
        city,
        code: values[Math.floor(values.length / 2)].code,
        temp: values.reduce((sum, item) => sum + item.temp, 0) / values.length,
        precip: values.reduce((sum, item) => sum + item.precip, 0),
      };
      weatherCache.set(cacheKey, result);
      return result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("погода недоступна");
}

async function weatherSummary(period, restaurant) {
  const selectedCity = weatherCityForRestaurant(restaurant);
  const cities = selectedCity ? [selectedCity] : ["nn", "dzer"];
  const results = await Promise.allSettled(cities.map((city) => weatherForCity(city, period)));
  const days =
    Math.round(
      (new Date(`${period.to}T12:00:00Z`) - new Date(`${period.from}T12:00:00Z`)) /
        86_400_000,
    ) + 1;
  return results
    .filter((result) => result.status === "fulfilled")
    .map(({ value }) => {
      const temp = `${value.temp >= 0 ? "+" : ""}${value.temp.toFixed(1).replace(".", ",")}°C`;
      const rain = days > 1 && value.precip > 0 ? `, осадки ${value.precip.toFixed(1).replace(".", ",")} мм` : "";
      return `${weatherEmoji(value.code)} ${WEATHER_LOCATIONS[value.city].short}: ${weatherDescription(value.code)}, ${temp}${rain}`;
    })
    .join(" · ");
}

function comparisonRows(data) {
  const current = new Map(data.current.restaurants.map((row) => [row.name, row]));
  const previous = new Map(data.previous.restaurants.map((row) => [row.name, row]));
  return [...new Set([...current.keys(), ...previous.keys()])]
    .map((name) => {
      const currentRevenue = current.get(name)?.revenue || 0;
      const previousRevenue = previous.get(name)?.revenue || 0;
      return {
        name,
        current: currentRevenue,
        previous: previousRevenue,
        change: previousRevenue
          ? percent(currentRevenue, previousRevenue)
          : currentRevenue
            ? "новый"
            : "0%",
      };
    })
    .sort((a, b) => b.current - a.current || b.previous - a.previous);
}

function reportText(data) {
  const subject = data.restaurant || "Все рестораны";
  const revenuePeriod = formatPeriod(data.period);
  const comparisonPeriod = formatPeriod(data.comparison);
  const lines = [
    `📊 ${subject}`,
    `Продажи: ${kindLabel(data.kind)}`,
    "",
    `Общая выручка за ${revenuePeriod}: ${money(data.current.total)}`,
    `Для сравнения — ${comparisonModeLabel(data.comparisonMode)} (${comparisonPeriod}): ${money(data.previous.total)}`,
    `Изменение: ${percent(data.current.total, data.previous.total)}`,
  ];
  if (data.weather) lines.push(`Погода: ${data.weather}`);
  if (!data.restaurant && data.current.restaurants.length) {
    lines.push("", "По ресторанам:");
    for (const row of data.current.restaurants) {
      lines.push(`• ${row.name}: ${money(row.revenue)}`);
    }
  }
  return lines.join("\n");
}

function detailedComparisonText(data) {
  const subject = data.restaurant || "Все рестораны";
  const rows = comparisonRows(data);
  const lines = [
    "Ресторан / склад".padEnd(24) +
      "Сейчас, руб.".padStart(15) +
      "Сравнение, руб.".padStart(17) +
      "Изм.".padStart(8),
  ];
  lines.push("-".repeat(64));
  if (!rows.length) {
    lines.push("За выбранные периоды данных нет.");
  } else {
    for (const row of rows) {
      const name = row.name.length > 23 ? `${row.name.slice(0, 22)}…` : row.name;
      const current = String(Math.round(row.current)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
      const previous = String(Math.round(row.previous)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
      lines.push(
        name.padEnd(24) +
          current.padStart(15) +
          previous.padStart(17) +
          row.change.padStart(8),
      );
    }
  }
  return [
    `📊 <b>Детальное сравнение: ${escapeHtml(subject)}</b>`,
    `${escapeHtml(formatPeriod(data.period))} и ${escapeHtml(formatPeriod(data.comparison))}`,
    `Продажи: ${escapeHtml(kindLabel(data.kind))}`,
    "",
    `<pre>${escapeHtml(lines.join("\n"))}</pre>`,
  ].join("\n");
}

function formatDate(value) {
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

function formatPeriod(period) {
  return period.from === period.to
    ? formatDate(period.from)
    : `${formatDate(period.from)} — ${formatDate(period.to)}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizeNameKey(value) {
  return String(value || "")
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/\u00a0/g, " ")
    .replace(/[.,;:()\-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isExcludedWarehouse(value) {
  const key = normalizeNameKey(value);
  return EXCLUDED_WAREHOUSES.some((blocked) => blocked && key.includes(blocked));
}

function splitRestaurantName(name) {
  const original = String(name || "").trim();
  const key = normalizeNameKey(original);
  let group = original;
  if (/белинского(?: д)? 61/.test(key)) {
    group = "Самурай, Белинского, д.61";
  } else if (key.includes("бп 63") || key.includes("покровская 63")) {
    group = "Самурай, Б. Покровская 63";
  } else if (/моторн/i.test(original) && /(пер|2к1|2\/1)/i.test(original)) {
    group = "Самурай Доставка Моторный пер 2к1";
  } else if (/коминтерн/i.test(original) && /166/.test(original)) {
    group = "Самурай Доставка Коминтерна 166";
  } else if (/^RIBS\b/i.test(original)) {
    group = "RIBS";
  } else if (/^Ресторан XIX\b/i.test(original)) {
    group = "Ресторан XIX";
  } else if (key.includes("винедо") || key.includes("vinedo")) {
    group = "ВИНЕДО";
  } else if (/^Самурай,\s*/i.test(original)) {
    group = original.replace(/\s*\([^)]*\)\s*$/g, "").trim();
    if (/^Самурай,\s*Октября,/i.test(group) && /(^|[^\d])2([^\d]|$)/.test(group)) {
      group = "Самурай, Октября, 2";
    }
    if (/^Самурай,\s*Веденяпина/i.test(group) && /1А/i.test(group)) {
      group = "Самурай, Веденяпина, 1А";
    }
    if (/^Самурай,\s*(Гагарина,\s*35|Парк Швейцария)/i.test(group)) {
      group = "Самурай, Парк Швейцария";
    }
    if (/^самурай гагарина 224[аa]$/.test(normalizeNameKey(group))) {
      group = "Самурай, Гагарина, 224А";
    }
  } else if (/^Детский центр Жюль Верн\b/i.test(original)) {
    group = "Детский центр Жюль Верн";
  } else {
    group = original.replace(/\s*\([^)]*\)\s*$/g, "").trim();
  }
  return group || original;
}

function warehouseKind(name) {
  if (/кухн/i.test(name)) return "kitchen";
  if (/бар/i.test(name)) return "bar";
  return "other";
}

function kindLabel(kind) {
  if (kind === "kitchen") return "Кухня";
  if (kind === "bar") return "Бар";
  return "Всё";
}

function periodDays(period) {
  return Math.round(
    (new Date(`${period.to}T12:00:00Z`) - new Date(`${period.from}T12:00:00Z`)) /
      86_400_000,
  ) + 1;
}

function pdfBuffer(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 44,
      bufferPages: true,
      info: { Title: "Отчёт по выручке" },
    });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.font(fontPath);
    const green = "#198c79";
    const darkGreen = "#173c34";
    const paleGreen = "#eaf6f2";
    const border = "#c9ded7";
    const pageLeft = 40;
    const pageWidth = 515;
    const days = periodDays(data.period);
    const showDetailedComparison = days > 1;
    const restaurantCount = data.restaurant
      ? data.current.total
        ? 1
        : 0
      : data.current.restaurants.length;

    doc.rect(pageLeft, 40, pageWidth, 64).fill("#eef8f5");
    doc.rect(pageLeft, 40, 4, 64).fill(green);
    doc.fontSize(19).fillColor(darkGreen).text("Отчёт по выручке ресторанов", 56, 56);
    const subtitle =
      data.period.from === data.period.to
        ? `За ${formatDate(data.period.from)}`
        : `За ${formatDate(data.period.from)} - ${formatDate(data.period.to)}`;
    doc.fontSize(9.5).fillColor("#5d716b").text(subtitle, 56, 82);
    if (data.restaurant || data.kind !== "all") {
      doc.text(
        `${data.restaurant || "Все рестораны"} · ${kindLabel(data.kind)}`,
        300,
        82,
        { width: 235, align: "right" },
      );
    }

    const cardY = 124;
    const cardGap = 8;
    const cardWidth = (pageWidth - cardGap * 2) / 3;
    const cards = [
      ["Общая выручка", money(data.current.total), "#edf8f4", green],
      ["Ресторанов", String(restaurantCount), "#fff8ec", "#e9a735"],
      ["Дней в выборке", String(days), "#f2f6fb", "#537ca1"],
    ];
    cards.forEach(([label, value, fill, accent], index) => {
      const x = pageLeft + index * (cardWidth + cardGap);
      doc.roundedRect(x, cardY, cardWidth, 50, 5).fillAndStroke(fill, border);
      doc.roundedRect(x, cardY, 3, 50, 2).fill(accent);
      doc.fontSize(8.5).fillColor("#60736d").text(label, x + 10, cardY + 10);
      doc.fontSize(12).fillColor(darkGreen).text(value, x + 10, cardY + 27, {
        width: cardWidth - 18,
      });
    });

    doc.fontSize(13).fillColor(darkGreen).text(
      `Сравнение: ${comparisonModeLabel(data.comparisonMode)}`,
      pageLeft,
      198,
    );
    doc.rect(pageLeft, 218, pageWidth, 24).fill(green);
    doc.fontSize(8.5).fillColor("#ffffff");
    doc.text(
      formatPeriod(data.period).replace(" — ", " - "),
      pageLeft + 8,
      226,
      { width: 160 },
    );
    doc.text(
      formatPeriod(data.comparison).replace(" — ", " - "),
      pageLeft + 185,
      226,
      { width: 160 },
    );
    doc.text("Изменение", pageLeft + 380, 226, { width: 125 });
    doc.rect(pageLeft, 242, pageWidth, 28).fillAndStroke("#ffffff", border);
    doc.fontSize(9.5).fillColor(darkGreen);
    doc.text(money(data.current.total), pageLeft + 8, 251, { width: 160 });
    doc.text(money(data.previous.total), pageLeft + 185, 251, { width: 160 });
    doc.text(percent(data.current.total, data.previous.total), pageLeft + 380, 251, {
      width: 125,
    });

    let detailTitleY = 290;
    if (data.weather) {
      const pdfWeather = data.weather
        .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
        .replace(/\s+/g, " ")
        .trim();
      doc.roundedRect(pageLeft, 280, pageWidth, 40, 5).fillAndStroke("#eef6fb", "#cadde9");
      drawPdfWeatherIcon(doc, pageLeft + 3, 299, pdfWeatherIconType(data.weather));
      doc.fontSize(8).fillColor("#537ca1").text("ПОГОДА", pageLeft + 43, 289);
      doc.fontSize(9.5).fillColor(darkGreen).text(pdfWeather, pageLeft + 105, 288, {
        width: pageWidth - 117,
      });
      detailTitleY = 338;
    }
    doc.fontSize(13).fillColor(darkGreen).text(
      showDetailedComparison
        ? data.restaurant
          ? "Детальное сравнение по складам"
          : "Детальное сравнение по ресторанам"
        : data.restaurant
          ? "Выручка по складам"
          : "Выручка по ресторанам",
      pageLeft,
      detailTitleY,
    );
    const rows = showDetailedComparison
      ? comparisonRows(data)
      : data.current.restaurants.map((row) => ({ ...row, current: row.revenue }));
    const tableHeaderHeight = showDetailedComparison ? 22 : 20;
    const tableRowHeight = showDetailedComparison ? 22 : 19;
    let tableY = detailTitleY + 20;
    const drawTableHeader = () => {
      doc.rect(pageLeft, tableY, pageWidth, tableHeaderHeight).fill(green);
      doc.fontSize(8.5).fillColor("#ffffff");
      doc.text(data.restaurant ? "Склад" : "Ресторан", pageLeft + 8, tableY + 6, {
        width: 245,
      });
      if (showDetailedComparison) {
        doc.text("Текущий", pageLeft + 260, tableY + 6, { width: 90 });
        doc.text("Сравнение", pageLeft + 355, tableY + 6, { width: 95 });
        doc.text("Изм.", pageLeft + 460, tableY + 6, { width: 50 });
      } else {
        doc.text("Выручка", pageLeft + 355, tableY + 6, { width: 150, align: "right" });
      }
      tableY += tableHeaderHeight;
    };
    drawTableHeader();
    if (!rows.length) {
      doc.rect(pageLeft, tableY, pageWidth, 28).fillAndStroke("#ffffff", border);
      doc.fontSize(9.5).fillColor("#60736d").text(
        "За выбранный период данных нет.",
        pageLeft + 8,
        tableY + 9,
      );
    } else {
      for (let index = 0; index < rows.length; index += 1) {
        if (tableY + tableRowHeight > (showDetailedComparison ? 752 : 764)) {
          doc.addPage().font(fontPath);
          tableY = 48;
          drawTableHeader();
        }
        const row = rows[index];
        doc.rect(pageLeft, tableY, pageWidth, tableRowHeight)
          .fillAndStroke(index % 2 ? "#f7fbfa" : paleGreen, border);
        doc.fontSize(showDetailedComparison ? 7.5 : 7.2).fillColor(darkGreen);
        const rowTextY = tableY + (showDetailedComparison ? 7 : 5.5);
        doc.text(row.name, pageLeft + 8, rowTextY, { width: 245, ellipsis: true });
        if (showDetailedComparison) {
          doc.text(money(row.current), pageLeft + 260, rowTextY, { width: 90 });
          doc.text(money(row.previous), pageLeft + 355, rowTextY, { width: 95 });
          doc.text(row.change, pageLeft + 460, rowTextY, { width: 50 });
        } else {
          doc.text(money(row.current), pageLeft + 355, rowTextY, {
            width: 150,
            align: "right",
          });
        }
        tableY += tableRowHeight;
      }
    }
    const pageCount = doc.bufferedPageRange().count;
    if (pageCount) {
      for (let index = 0; index < pageCount; index += 1) {
        doc.switchToPage(index);
        doc.fontSize(8).fillColor("#82909c").text(
          `Страница ${index + 1} из ${pageCount}`,
          44,
          780,
          { width: 501, align: "right", lineBreak: false },
        );
      }
    }
    doc.end();
  });
}

function mainKeyboard(userId, period = periodPreset("yesterday"), comparisonMode = "previous") {
  const rows = [
    [{ text: "📅 Выбрать период", callback_data: "period" }],
    [{ text: "🏪 Выбрать ресторан", callback_data: "restaurant" }],
    [{ text: "🍽 Продажи: кухня / бар", callback_data: "kind" }],
    [{
      text: `📆 Сравнение: ${comparisonModeLabel(comparisonMode)}`,
      callback_data: "compare_mode",
    }],
  ];
  rows.push([{ text: "📄 Получить PDF", callback_data: "pdf" }]);
  if (adminUsers.has(userId)) {
    rows.push([{ text: "🔄 Обновить данные", callback_data: "refresh" }]);
  }
  rows.push([{ text: "🏠 Главное меню", callback_data: "home" }]);
  return { inline_keyboard: rows };
}

const periodKeyboard = {
  inline_keyboard: [
    [
      { text: "Сегодня", callback_data: "p:today" },
      { text: "Вчера", callback_data: "p:yesterday" },
    ],
    [
      { text: "Эта неделя", callback_data: "p:week" },
      { text: "Прошлая неделя", callback_data: "p:prev_week" },
    ],
    [
      { text: "Этот месяц", callback_data: "p:month" },
      { text: "Прошлый месяц", callback_data: "p:prev_month" },
    ],
    [{ text: "📆 Текущий год ↔ прошлый", callback_data: "p:year_compare" }],
    [{ text: "Свой период", callback_data: "p:custom" }],
  ],
};

function refreshKeyboard(period) {
  const selectedLabel = period.from === period.to
    ? formatDate(period.from)
    : `${formatDate(period.from)} — ${formatDate(period.to)}`;
  return {
    inline_keyboard: [
      [
        { text: "Сегодня", callback_data: "refresh:today" },
        { text: "Вчера", callback_data: "refresh:yesterday" },
      ],
      [{ text: `Выбранный период: ${selectedLabel}`, callback_data: "refresh:selected" }],
      [{ text: "Свой период", callback_data: "refresh:custom" }],
    ],
  };
}

function session(userId) {
  if (!sessions.has(userId)) {
    sessions.set(userId, {
      period: periodPreset("yesterday"),
      restaurant: null,
      kind: "all",
      comparisonMode: "previous",
    });
  }
  return sessions.get(userId);
}

async function showReport(chatId, userId) {
  const currentSession = session(userId);
  if (!hasSalesAccess(userId)) {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "🔒 Доступ к продажам пока не настроен. Администратор должен назначить вам рестораны или склады.",
    });
    return;
  }
  const data = await reportData(
    currentSession.period,
    currentSession.restaurant,
    currentSession.kind,
    [],
    currentSession.comparisonMode,
    userId,
  );
  await telegram("sendMessage", {
    chat_id: chatId,
    text: reportText(data),
    reply_markup: mainKeyboard(userId, currentSession.period, currentSession.comparisonMode),
  });
}

async function restaurantKeyboard(userId) {
  const period = periodPreset("month");
  const names = [...new Set((await databaseRows(period.from, period.to)).filter((row) => canViewRow(userId, row)).map((row) => row.restaurant))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, "ru"));
  return {
    inline_keyboard: [
      [{ text: "Все рестораны", callback_data: "r:all" }],
      ...names.slice(0, 80).map((name, index) => [
        { text: name.slice(0, 60), callback_data: `r:${index}` },
      ]),
    ],
    names,
  };
}

function parseCustomPeriod(text) {
  const match = text.trim().match(
    /^(\d{2})\.(\d{2})\.(\d{4})(?:\s*[-–]\s*(\d{2})\.(\d{2})\.(\d{4}))?$/,
  );
  if (!match) return null;
  const from = `${match[3]}-${match[2]}-${match[1]}`;
  const to = match[4] ? `${match[6]}-${match[5]}-${match[4]}` : from;
  if (from > to || Number.isNaN(new Date(`${from}T12:00:00Z`).getTime()) ||
      Number.isNaN(new Date(`${to}T12:00:00Z`).getTime())) return null;
  const days = (new Date(`${to}T12:00:00Z`) - new Date(`${from}T12:00:00Z`)) / 86_400_000 + 1;
  return days <= 366 ? { from, to, label: "Произвольный период" } : null;
}

function canViewRow(userId, row) {
  if (adminUsers.has(userId)) return true;
  if (!Number.isSafeInteger(userId) || !allowedUsers.has(userId)) return false;
  const scope = readAccessState().users[String(userId)]?.salesAccess;
  if (!scope) return false;
  if (scope.mode === "all") return true;
  return (scope.restaurants || []).includes(row.restaurant) ||
    (scope.warehouseIds || []).includes(row.warehouseId);
}

function hasSalesAccess(userId) {
  if (adminUsers.has(userId)) return true;
  if (!allowedUsers.has(userId)) return false;
  const scope = readAccessState().users[String(userId)]?.salesAccess;
  return Boolean(scope && (scope.mode === "all" || scope.restaurants?.length || scope.warehouseIds?.length));
}

let settingsCatalogCache;
async function settingsCatalog() {
  if (settingsCatalogCache && Date.now() - settingsCatalogCache.savedAt < 3600_000) return settingsCatalogCache.data;
  const today = isoDate(moscowToday());
  const rows = await databaseRows(addDays(today, -366), today);
  const warehouses = [...new Map(rows.map((row) => [row.warehouseId, {
    id: row.warehouseId, name: row.warehouse, restaurant: row.restaurant, kind: row.kind,
  }])).values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const restaurants = [...new Set(warehouses.map((row) => row.restaurant))].sort((a, b) => a.localeCompare(b, "ru"));
  const data = { restaurants, warehouses };
  settingsCatalogCache = { savedAt: Date.now(), data };
  return data;
}

async function showSalesAccess(chatId, adminId, targetId) {
  if (!adminUsers.has(adminId) || adminUsers.has(targetId) || !allowedUsers.has(targetId)) {
    throw new Error("Ограничения доступны для разрешённых сотрудников");
  }
  const state = readAccessState();
  const record = state.users[String(targetId)];
  const scope = record?.salesAccess || { mode: "all", restaurants: [], warehouseIds: [] };
  const today = isoDate(moscowToday());
  const rows = await databaseRows(addDays(today, -366), today);
  const restaurants = [...new Set(rows.map((row) => row.restaurant))].sort((a, b) => a.localeCompare(b, "ru"));
  const warehouses = [...new Map(rows.map((row) => [row.warehouseId, row])).values()]
    .sort((a, b) => a.warehouse.localeCompare(b.warehouse, "ru"));
  const options = [
    ...restaurants.map((name) => ({ type: "restaurant", value: name, label: `🏪 ${name}` })),
    ...warehouses.map((row) => ({ type: "warehouse", value: row.warehouseId, label: `📦 ${row.warehouse}` })),
  ];
  const selector = session(adminId);
  selector.salesAccessTarget = targetId;
  selector.salesAccessOptions = options;
  await telegram("sendMessage", {
    chat_id: chatId,
    text: `🔐 Доступ к продажам: ${record ? displayUser(record) : targetId}\n` +
      (scope.mode === "all" ? "Сейчас доступны все продажи." : "Доступны только отмеченные рестораны и склады. Если ничего не отмечено — продажи недоступны.") +
      "\nРесторан разрешает все его склады. Для доступа к одному складу отметьте только склад. Ограничения действуют в боте, PDF и рассылке.",
    reply_markup: { inline_keyboard: [
      [{ text: "🌐 Разрешить всё", callback_data: `access:all:${targetId}` },
       { text: "🔒 Закрыть всё", callback_data: `access:none:${targetId}` }],
      ...options.map((option, index) => [{
        text: `${scope.mode === "all" || (option.type === "restaurant" ? scope.restaurants : scope.warehouseIds)?.includes(option.value) ? "✅" : "⬜️"} ${option.label}`.slice(0, 64),
        callback_data: `access:scope:${targetId}:${index}`,
      }]),
      [{ text: "👥 Пользователи", callback_data: "access:list" }],
    ] },
  });
}

function readAccessState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(accessFile, "utf8"));
    if (!parsed || typeof parsed !== "object") return { users: {}, mailing: {} };
    parsed.users ||= {};
    parsed.mailing ||= {};
    return parsed;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { users: {}, mailing: {} };
  }
}

function writeAccessState(state) {
  const temporary = `${accessFile}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, accessFile);
}

function loadApprovedUsers() {
  const state = readAccessState();
  allowedUsers.clear();
  for (const id of adminUsers) allowedUsers.add(id);
  for (const record of Object.values(state.users)) {
    if (record?.status === "approved" && Number.isSafeInteger(Number(record.id))) {
      allowedUsers.add(Number(record.id));
    }
  }
}

function mailingTime(state = readAccessState()) {
  return /^\d{2}:\d{2}$/.test(state.mailing?.time || "")
    ? state.mailing.time
    : autoReportTime;
}

function mailingRecord(state, userId) {
  state.mailing ||= {};
  state.mailing.users ||= {};
  const key = String(userId);
  if (!state.mailing.users[key]) {
    state.mailing.users[key] = {
      enabled: adminUsers.has(Number(userId)),
      kind: "all",
      excludedRestaurants: [],
    };
  }
  const record = state.mailing.users[key];
  record.kind = ["all", "kitchen", "bar"].includes(record.kind) ? record.kind : "all";
  record.excludedRestaurants = Array.isArray(record.excludedRestaurants)
    ? [...new Set(record.excludedRestaurants.map((name) => splitRestaurantName(name)))]
    : [];
  return record;
}

function accessUserRecord(state, userId) {
  const existing = state.users[String(userId)];
  if (existing) return existing;
  return {
    id: Number(userId),
    firstName: adminUsers.has(Number(userId)) ? "Администратор" : "Пользователь",
    lastName: "",
    username: "",
    status: "approved",
  };
}

function mailingRecipients(state = readAccessState()) {
  return [...allowedUsers]
    .map((id) => ({ id, user: accessUserRecord(state, id), config: mailingRecord(state, id) }))
    .sort((a, b) => Number(adminUsers.has(b.id)) - Number(adminUsers.has(a.id)));
}

function displayUser(record) {
  const name = record.displayName || [record.firstName, record.lastName].filter(Boolean).join(" ") || "Без имени";
  const username = record.username ? `@${record.username}` : "без username";
  return `${name} (${username}, ID ${record.id})`;
}

async function requestAccess(message) {
  const userId = message.from.id;
  const state = readAccessState();
  const existing = state.users[String(userId)];
  if (existing?.status === "pending") {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "⏳ Заявка уже отправлена администратору. Ожидайте решения.",
    });
    return;
  }
  const record = {
    ...existing,
    id: userId,
    firstName: String(message.from.first_name || ""),
    lastName: String(message.from.last_name || ""),
    username: String(message.from.username || ""),
    status: "pending",
    requestedAt: new Date().toISOString(),
    salesAccess: existing?.salesAccess || closedSalesAccess(),
  };
  state.users[String(userId)] = record;
  state.mailing ||= {};
  state.mailing.users ||= {};
  state.mailing.users[String(userId)] ||= disabledMailing();
  writeAccessState(state);
  await telegram("sendMessage", {
    chat_id: message.chat.id,
    text: "✅ Заявка на доступ отправлена администратору.",
  });
  for (const adminId of adminUsers) {
    await telegram("sendMessage", {
      chat_id: adminId,
      text: `🔐 Новый запрос на доступ\n${displayUser(record)}`,
      reply_markup: {
        inline_keyboard: [[
          { text: "Настроить доступ в приложении", url: settingsAppUrl },
        ]],
      },
    }).catch((error) => console.error(`Оповещение администратора ${adminId}:`, error));
  }
}

async function decideAccess(adminId, targetId, decision) {
  if (!adminUsers.has(adminId)) throw new Error("Только администратор управляет доступом");
  const state = readAccessState();
  const record = state.users[String(targetId)];
  if (!record) throw new Error("Заявка пользователя не найдена");
  record.status = decision;
  record.decidedAt = new Date().toISOString();
  record.decidedBy = adminId;
  writeAccessState(state);
  if (decision === "approved") {
    allowedUsers.add(targetId);
    await telegram("sendMessage", {
      chat_id: targetId,
      text: "✅ Администратор разрешил доступ. Нажмите /start.",
    });
  } else {
    allowedUsers.delete(targetId);
    await telegram("sendMessage", {
      chat_id: targetId,
      text: "❌ Администратор отклонил заявку на доступ.",
    });
  }
  return record;
}

async function showAccessUsers(chatId, adminId) {
  if (!adminUsers.has(adminId)) throw new Error("Доступно только администратору");
  const state = readAccessState();
  const records = [...new Map([
    ...[...allowedUsers].map((id) => [String(id), { id, status: "approved" }]),
    ...Object.values(state.users).map((record) => [String(record.id), record]),
  ]).values()];
  const approved = records.filter((record) => record.status === "approved");
  const pending = records.filter((record) => record.status === "pending");
  const text = [
    "👥 Управление пользователями",
    `Разрешено: ${allowedUsers.size}`,
    `Ожидают решения: ${pending.length}`,
    "",
    ...approved.map((record) => `✅ ${displayUser(record)}`),
    ...pending.map((record) => `⏳ ${displayUser(record)}`),
  ].join("\n");
  const buttons = [
    ...pending.map((record) => [
      { text: `✅ ${record.firstName || record.id}`, callback_data: `access:approve:${record.id}` },
      { text: "❌", callback_data: `access:reject:${record.id}` },
    ]),
    ...approved.map((record) => [
      ...(!adminUsers.has(record.id) ? [{ text: `🔐 Продажи: ${record.firstName || record.id}`, callback_data: `access:sales:${record.id}` }] : []),
      { text: `🚫 Отключить ${record.firstName || record.id}`, callback_data: `access:revoke:${record.id}` },
    ]),
  ];
  await telegram("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: buttons.length ? { inline_keyboard: buttons } : undefined,
  });
}

async function showMailingSettings(chatId, adminId) {
  if (!adminUsers.has(adminId)) throw new Error("Доступно только администратору");
  const state = readAccessState();
  const recipients = mailingRecipients(state);
  writeAccessState(state);
  const lines = [
    "⚙️ Ежедневный отчёт за вчера",
    `Время отправки: ${mailingTime(state)} МСК`,
    "",
    ...recipients.map(({ user, config }) =>
      `${config.enabled ? "✅" : "⚪️"} ${displayUser(user)} · ${kindLabel(config.kind)} · исключено: ${config.excludedRestaurants.length}`,
    ),
  ];
  await telegram("sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    reply_markup: {
      inline_keyboard: [
        [{ text: `🕘 Время: ${mailingTime(state)} МСК`, callback_data: "mail:time" }],
        [{ text: "🧪 Отправить тест сейчас", callback_data: "mail:test" }],
        ...recipients.map(({ id, user, config }) => [{
          text: `${config.enabled ? "✅" : "⚪️"} ${user.firstName || user.username || id}`,
          callback_data: `mail:u:${id}`,
        }]),
      ],
    },
  });
}

async function showMailingUser(chatId, adminId, targetId) {
  if (!adminUsers.has(adminId)) throw new Error("Доступно только администратору");
  if (!allowedUsers.has(targetId)) throw new Error("Пользователь не имеет доступа к боту");
  const state = readAccessState();
  const user = accessUserRecord(state, targetId);
  const config = mailingRecord(state, targetId);
  writeAccessState(state);
  await telegram("sendMessage", {
    chat_id: chatId,
    text: [
      `📨 Ежедневный отчёт: ${displayUser(user)}`,
      `Отправка: ${config.enabled ? "включена" : "выключена"}`,
      `Продажи: ${kindLabel(config.kind)}`,
      `Исключено ресторанов: ${config.excludedRestaurants.length}`,
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [
        [{
          text: config.enabled ? "⏸ Выключить отправку" : "▶️ Включить отправку",
          callback_data: `mail:toggle:${targetId}`,
        }],
        [
          { text: `${config.kind === "all" ? "✅ " : ""}Всё`, callback_data: `mail:k:${targetId}:all` },
          { text: `${config.kind === "kitchen" ? "✅ " : ""}Кухня`, callback_data: `mail:k:${targetId}:kitchen` },
          { text: `${config.kind === "bar" ? "✅ " : ""}Бар`, callback_data: `mail:k:${targetId}:bar` },
        ],
        [{ text: "🏪 Исключить рестораны", callback_data: `mail:restaurants:${targetId}` }],
        [{ text: "⬅️ К рассылке", callback_data: "mail:list" }],
      ],
    },
  });
}

async function showMailingRestaurants(chatId, adminId, targetId) {
  if (!adminUsers.has(adminId)) throw new Error("Доступно только администратору");
  const state = readAccessState();
  const config = mailingRecord(state, targetId);
  const period = periodPreset("month");
  const names = [...new Set(
    (await databaseRows(period.from, period.to)).map((row) => row.restaurant),
  )].filter(Boolean).sort((a, b) => a.localeCompare(b, "ru"));
  session(adminId).mailingRestaurantNames = names;
  session(adminId).mailingTargetId = targetId;
  const excluded = new Set(config.excludedRestaurants);
  await telegram("sendMessage", {
    chat_id: chatId,
    text: "Выберите рестораны, которые НЕ нужно включать в ежедневный отчёт:",
    reply_markup: mailingRestaurantsMarkup(names, excluded, targetId),
  });
}

function mailingRestaurantsMarkup(names, excluded, targetId) {
  return {
    inline_keyboard: [
      ...names.map((name, index) => [{
        text: `${excluded.has(name) ? "🚫" : "✅"} ${name}`.slice(0, 60),
        callback_data: `mail:x:${targetId}:${index}`,
      }]),
      [{ text: "♻️ Включить все рестораны", callback_data: `mail:clear:${targetId}` }],
      [{ text: "⬅️ Готово", callback_data: `mail:u:${targetId}` }],
    ],
  };
}

function rememberAllowedUser(message) {
  const userId = message.from?.id;
  if (!userId || !allowedUsers.has(userId)) return;
  const state = readAccessState();
  const existing = state.users[String(userId)] || { id: userId, status: "approved" };
  existing.firstName = String(message.from.first_name || existing.firstName || "");
  existing.lastName = String(message.from.last_name || existing.lastName || "");
  existing.username = String(message.from.username || existing.username || "");
  if (!adminUsers.has(userId)) existing.status = "approved";
  state.users[String(userId)] = existing;
  mailingRecord(state, userId);
  writeAccessState(state);
}

async function refreshData(chatId, period) {
  if (!cronSecret) throw new Error("Для обновления не задан CRON_SECRET");
  const days = Math.round(
    (new Date(`${period.to}T12:00:00Z`) - new Date(`${period.from}T12:00:00Z`)) / 86_400_000,
  ) + 1;
  if (days > 31) {
    throw new Error("За одно обновление можно выбрать период не более 31 дня");
  }
  const periodText = period.from === period.to
    ? formatDate(period.from)
    : `${formatDate(period.from)} — ${formatDate(period.to)}`;
  await telegram("sendMessage", {
    chat_id: chatId,
    text: `Обновляю данные из Saby за ${periodText}…`,
  });
  const response = await fetch(revenueApiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cron-secret": cronSecret,
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
    },
    body: JSON.stringify({ from: period.from, to: period.to }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Ошибка обновления ${response.status}`);
  const yesterday = periodPreset("yesterday");
  if (period.from === yesterday.from && period.to === yesterday.to) {
    fs.writeFileSync(refreshStateFile, `${JSON.stringify({
      date: period.from,
      updatedRows: Number(body.updatedRows) || 0,
      completedAt: new Date().toISOString(),
      source: "telegram",
    }, null, 2)}\n`, { mode: 0o600 });
  }
  await telegram("sendMessage", {
    chat_id: chatId,
    text: `✅ Данные за ${periodText} обновлены. Строк: ${body.updatedRows}.`,
  });
}

async function handleMessage(message) {
  loadApprovedUsers();
  const userId = message.from?.id;
  const chatId = message.chat?.id;
  if (!userId || !chatId) return;
  if (!allowedUsers.has(userId)) {
    await requestAccess(message);
    return;
  }
  rememberAllowedUser(message);
  const currentSession = session(userId);
  if (currentSession.awaitingMailingTime) {
    if (!adminUsers.has(userId)) throw new Error("Только администратор меняет время");
    const value = String(message.text || "").trim();
    const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!match) {
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Введите время по Москве в формате ЧЧ:ММ, например 09:30.",
      });
      return;
    }
    const state = readAccessState();
    state.mailing ||= {};
    state.mailing.time = value;
    writeAccessState(state);
    const runState = readState();
    const today = moscowDateTime().date;
    runState.dailyReportDate = today;
    runState.dailyReportSentTo = [];
    delete runState.lastAutoReportDate;
    writeState(runState);
    currentSession.awaitingMailingTime = false;
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `✅ Время ежедневной отправки установлено: ${value} МСК.`,
    });
    await showMailingSettings(chatId, userId);
    return;
  }
  if (currentSession.awaitingCustomPeriod) {
    const period = parseCustomPeriod(message.text || "");
    if (!period) {
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Введите период в формате 01.07.2026-28.07.2026 (не более 366 дней).",
      });
      return;
    }
    currentSession.period = period;
    currentSession.awaitingCustomPeriod = false;
    await showReport(chatId, userId);
    return;
  }
  if (currentSession.awaitingRefreshPeriod) {
    if (!adminUsers.has(userId)) throw new Error("Только администратор обновляет данные");
    const period = parseCustomPeriod(message.text || "");
    if (!period || periodDays(period) > 31) {
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Введите период в формате 01.09.2026-05.09.2026 (не более 31 дня).",
      });
      return;
    }
    currentSession.awaitingRefreshPeriod = false;
    currentSession.period = period;
    await refreshData(chatId, period);
    await showReport(chatId, userId);
    return;
  }
  await showReport(chatId, userId);
}

async function handleCallback(query) {
  loadApprovedUsers();
  const userId = query.from?.id;
  const chatId = query.message?.chat?.id;
  if (!userId || !chatId) return;
  await telegram("answerCallbackQuery", { callback_query_id: query.id });
  const action = query.data || "";
  if (action.startsWith("access:") || action.startsWith("mail:")) {
    if (adminUsers.has(userId)) {
      await telegram("sendMessage", {
        chat_id: chatId, text: "Настройки сотрудников и рассылки перенесены в приложение: Настройки → Telegram.",
        reply_markup: { inline_keyboard: [[{ text: "Открыть настройки", url: settingsAppUrl }]] },
      });
    }
    return;
  }
  if (action.startsWith("access:")) {
    if (!adminUsers.has(userId)) {
      await telegram("sendMessage", { chat_id: chatId, text: "⛔ Только для администратора." });
      return;
    }
    if (action === "access:list") {
      await showAccessUsers(chatId, userId);
      return;
    }
    const [, decision, rawTargetId] = action.split(":");
    const targetId = Number(rawTargetId);
    if (!Number.isSafeInteger(targetId)) throw new Error("Некорректный ID пользователя");
    if (["sales", "all", "none", "scope"].includes(decision)) {
      if (adminUsers.has(targetId) || !allowedUsers.has(targetId)) throw new Error("Нельзя менять доступ администратора или отключённого пользователя");
      if (decision !== "sales") {
        const state = readAccessState();
        const record = state.users[String(targetId)] ||= { id: targetId, status: "approved" };
        if (decision === "all" || decision === "none") {
          record.salesAccess = { mode: decision === "all" ? "all" : "limited", restaurants: [], warehouseIds: [] };
        } else {
          const selector = session(userId);
          const option = selector.salesAccessOptions?.[Number(action.split(":")[3])];
          if (selector.salesAccessTarget !== targetId || !option) throw new Error("Откройте настройки доступа заново");
          const scope = record.salesAccess?.mode === "limited" ? record.salesAccess : { mode: "limited", restaurants: [], warehouseIds: [] };
          const field = option.type === "restaurant" ? "restaurants" : "warehouseIds";
          const selected = new Set(scope[field] || []);
          if (selected.has(option.value)) selected.delete(option.value);
          else selected.add(option.value);
          scope[field] = [...selected];
          record.salesAccess = scope;
        }
        writeAccessState(state);
        sessions.delete(targetId);
      }
      await showSalesAccess(chatId, userId, targetId);
      return;
    }
    if (decision === "revoke") {
      if (adminUsers.has(targetId)) throw new Error("Нельзя отключить администратора");
      const state = readAccessState();
      const record = state.users[String(targetId)];
      if (!record) throw new Error("Пользователь не найден");
      record.status = "revoked";
      record.decidedAt = new Date().toISOString();
      record.decidedBy = userId;
      writeAccessState(state);
      allowedUsers.delete(targetId);
      await telegram("sendMessage", {
        chat_id: targetId,
        text: "🚫 Администратор отключил ваш доступ.",
      }).catch(console.error);
      await telegram("sendMessage", {
        chat_id: chatId,
        text: `Доступ отключён: ${displayUser(record)}`,
      });
      return;
    }
    if (!["approve", "reject"].includes(decision)) throw new Error("Неизвестное решение");
    const record = await decideAccess(
      userId,
      targetId,
      decision === "approve" ? "approved" : "rejected",
    );
    await telegram("sendMessage", {
      chat_id: chatId,
      text: `${decision === "approve" ? "✅ Доступ разрешён" : "❌ Заявка отклонена"}: ${displayUser(record)}`,
    });
    return;
  }
  if (action.startsWith("mail:")) {
    if (!adminUsers.has(userId)) {
      await telegram("sendMessage", { chat_id: chatId, text: "⛔ Только для администратора." });
      return;
    }
    if (action === "mail:list") {
      await showMailingSettings(chatId, userId);
      return;
    }
    if (action === "mail:time") {
      session(userId).awaitingMailingTime = true;
      await telegram("sendMessage", {
        chat_id: chatId,
        text: `Текущее время: ${mailingTime()} МСК.\nВведите новое время в формате ЧЧ:ММ, например 09:30.`,
      });
      return;
    }
    if (action === "mail:test") {
      const accessState = readAccessState();
      const recipients = mailingRecipients(accessState).filter(({ config }) => config.enabled);
      if (!recipients.length) {
        await telegram("sendMessage", {
          chat_id: chatId,
          text: "Нет пользователей с включённой ежедневной рассылкой.",
        });
        return;
      }
      await telegram("sendMessage", {
        chat_id: chatId,
        text: `⏳ Формирую тестовый отчёт для ${recipients.length} получателей…`,
      });
      const period = periodPreset("yesterday");
      const failed = [];
      for (const { id, config } of recipients) {
        try {
          await sendDailyReport(id, config, period, true);
        } catch (error) {
          failed.push(id);
          console.error(`Тестовый автоотчёт для ${id}:`, error);
        }
      }
      await telegram("sendMessage", {
        chat_id: chatId,
        text: failed.length
          ? `⚠️ Тест завершён. Отправлено: ${recipients.length - failed.length}; ошибок: ${failed.length}.`
          : `✅ Тестовый отчёт отправлен всем получателям: ${recipients.length}.`,
      });
      return;
    }
    const parts = action.split(":");
    const operation = parts[1];
    const targetId = Number(parts[2]);
    if (!Number.isSafeInteger(targetId) || !allowedUsers.has(targetId)) {
      throw new Error("Пользователь рассылки не найден");
    }
    if (operation === "u") {
      await showMailingUser(chatId, userId, targetId);
      return;
    }
    const state = readAccessState();
    const config = mailingRecord(state, targetId);
    if (operation === "toggle") {
      config.enabled = !config.enabled;
      writeAccessState(state);
      await showMailingUser(chatId, userId, targetId);
      return;
    }
    if (operation === "k") {
      const kind = parts[3];
      if (!["all", "kitchen", "bar"].includes(kind)) throw new Error("Некорректный состав продаж");
      config.kind = kind;
      writeAccessState(state);
      await showMailingUser(chatId, userId, targetId);
      return;
    }
    if (operation === "restaurants") {
      await showMailingRestaurants(chatId, userId, targetId);
      return;
    }
    if (operation === "clear") {
      config.excludedRestaurants = [];
      writeAccessState(state);
      await showMailingRestaurants(chatId, userId, targetId);
      return;
    }
    if (operation === "x") {
      const index = Number(parts[3]);
      const names = session(userId).mailingRestaurantNames || [];
      if (session(userId).mailingTargetId !== targetId || !names[index]) {
        throw new Error("Список ресторанов устарел. Откройте настройки заново");
      }
      const name = names[index];
      const excluded = new Set(config.excludedRestaurants);
      if (excluded.has(name)) excluded.delete(name);
      else excluded.add(name);
      config.excludedRestaurants = [...excluded].sort((a, b) => a.localeCompare(b, "ru"));
      writeAccessState(state);
      await telegram("editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: query.message.message_id,
        reply_markup: mailingRestaurantsMarkup(names, excluded, targetId),
      });
      return;
    }
    throw new Error("Неизвестная настройка рассылки");
  }
  if (!allowedUsers.has(userId)) {
    await telegram("sendMessage", { chat_id: chatId, text: "⛔ Доступ запрещён." });
    return;
  }
  if (!hasSalesAccess(userId)) {
    await showReport(chatId, userId);
    return;
  }
  const currentSession = session(userId);
  if (action === "home") {
    await showReport(chatId, userId);
  } else if (action === "period") {
    await telegram("sendMessage", { chat_id: chatId, text: "Выберите период:", reply_markup: periodKeyboard });
  } else if (action.startsWith("p:")) {
    const kind = action.slice(2);
    if (kind === "custom") {
      currentSession.awaitingCustomPeriod = true;
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Введите даты, например: 01.07.2026-28.07.2026",
      });
    } else {
      if (kind === "year_compare") {
        currentSession.period = periodPreset("year");
        currentSession.comparisonMode = "year";
      } else {
        currentSession.period = periodPreset(kind);
      }
      await showReport(chatId, userId);
    }
  } else if (action === "restaurant") {
    const keyboard = await restaurantKeyboard(userId);
    currentSession.restaurantNames = keyboard.names;
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "Выберите ресторан:",
      reply_markup: { inline_keyboard: keyboard.inline_keyboard },
    });
  } else if (action.startsWith("r:")) {
    const value = action.slice(2);
    currentSession.restaurant =
      value === "all" ? null : currentSession.restaurantNames?.[Number(value)] || null;
    await showReport(chatId, userId);
  } else if (action === "kind") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "Что учитывать в выручке?",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Всё: кухня + бар", callback_data: "k:all" }],
          [
            { text: "Только кухня", callback_data: "k:kitchen" },
            { text: "Только бар", callback_data: "k:bar" },
          ],
        ],
      },
    });
  } else if (action.startsWith("k:")) {
    const kind = action.slice(2);
    currentSession.kind = ["all", "kitchen", "bar"].includes(kind) ? kind : "all";
    await showReport(chatId, userId);
  } else if (action === "compare_mode") {
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "С чем сравнивать выбранный период?",
      reply_markup: {
        inline_keyboard: [[
          { text: "Предыдущий период", callback_data: "cm:previous" },
          { text: "Прошлый год", callback_data: "cm:year" },
        ]],
      },
    });
  } else if (action.startsWith("cm:")) {
    currentSession.comparisonMode = action === "cm:year" ? "year" : "previous";
    await showReport(chatId, userId);
  } else if (action === "comparison") {
    if (periodDays(currentSession.period) <= 1) {
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Детальное сравнение доступно для периода от двух дней.",
      });
      return;
    }
    const data = await reportData(
      currentSession.period,
      currentSession.restaurant,
      currentSession.kind,
      [],
      currentSession.comparisonMode,
      userId,
    );
    await telegram("sendMessage", {
      chat_id: chatId,
      text: detailedComparisonText(data),
      parse_mode: "HTML",
      reply_markup: mainKeyboard(userId, currentSession.period, currentSession.comparisonMode),
    });
  } else if (action === "pdf") {
    const data = await reportData(
      currentSession.period,
      currentSession.restaurant,
      currentSession.kind,
      [],
      currentSession.comparisonMode,
      userId,
    );
    const bytes = await pdfBuffer(data);
    const filename = `revenue_${currentSession.period.from}_${currentSession.period.to}.pdf`;
    await sendDocument(chatId, bytes, filename, reportText(data).split("\n").slice(0, 7).join("\n"));
  } else if (action === "refresh") {
    if (!adminUsers.has(userId)) {
      await telegram("sendMessage", { chat_id: chatId, text: "⛔ Обновление доступно только администратору." });
      return;
    }
    await telegram("sendMessage", {
      chat_id: chatId,
      text: "За какую дату или период обновить данные из Saby?",
      reply_markup: refreshKeyboard(currentSession.period),
    });
  } else if (action.startsWith("refresh:")) {
    if (!adminUsers.has(userId)) {
      await telegram("sendMessage", { chat_id: chatId, text: "⛔ Обновление доступно только администратору." });
      return;
    }
    const choice = action.slice("refresh:".length);
    if (choice === "custom") {
      currentSession.awaitingRefreshPeriod = true;
      await telegram("sendMessage", {
        chat_id: chatId,
        text: "Введите дату или период, например 01.09.2026 или 01.09.2026-05.09.2026 (не более 31 дня).",
      });
      return;
    }
    const period = choice === "selected"
      ? currentSession.period
      : periodPreset(choice);
    currentSession.period = period;
    await refreshData(chatId, period);
    await showReport(chatId, userId);
  }
}

async function handleUpdate(update) {
  try {
    if (update.callback_query) await handleCallback(update.callback_query);
    else if (update.message) await handleMessage(update.message);
  } catch (error) {
    console.error("Ошибка обработки Telegram update", error);
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    if (chatId) {
      await telegram("sendMessage", {
        chat_id: chatId,
        text: `Не удалось выполнить запрос: ${error instanceof Error ? error.message : "неизвестная ошибка"}`,
      }).catch(console.error);
    }
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function writeState(value) {
  fs.writeFileSync(stateFile, `${JSON.stringify(value, null, 2)}\n`);
}

function lastRefreshState() {
  try {
    return JSON.parse(fs.readFileSync(refreshStateFile, "utf8"));
  } catch {
    return {};
  }
}

function moscowDateTime() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
  };
}

async function sendDailyReport(id, config, period, isTest = false) {
  loadApprovedUsers();
  if (!hasSalesAccess(id)) return;
  const data = await reportData(period, null, config.kind, config.excludedRestaurants, "previous", id);
  const bytes = await pdfBuffer(data);
  await sendDocument(
    id,
    bytes,
    `revenue_${period.from}.pdf`,
    [
      `${isTest ? "Тестовый" : "Ежедневный"} отчёт за ${formatDate(period.from)}`,
      `Продажи: ${kindLabel(config.kind)}`,
      `Общая выручка: ${money(data.current.total)}`,
    ].join("\n"),
  );
}

async function maybeSendAutomaticReport() {
  loadApprovedUsers();
  if (!autoReportEnabled) return;
  const { date, time } = moscowDateTime();
  const saved = readState();
  const accessState = readAccessState();
  const sendTime = mailingTime(accessState);
  if (time < sendTime) return;
  if (saved.dailyReportDate !== date) {
    saved.dailyReportDate = date;
    saved.dailyReportSentTo = [];
  }
  const alreadySent = new Set(saved.dailyReportSentTo || []);
  const recipients = mailingRecipients(accessState).filter(
    ({ id, config }) => config.enabled && hasSalesAccess(id) && !alreadySent.has(id),
  );
  if (!recipients.length) return;
  const period = periodPreset("yesterday");
  const refresh = lastRefreshState();
  if (refresh.date !== period.from || !(Number(refresh.updatedRows) > 0)) {
    if (saved.refreshAlertDate !== date) {
      saved.refreshAlertDate = date;
      writeState(saved);
      for (const adminId of adminUsers) {
        await telegram("sendMessage", {
          chat_id: adminId,
          text: `⚠️ Автоотчёт за ${formatDate(period.from)} не отправлен: обновление данных из Saby не подтверждено.`,
        }).catch(console.error);
      }
    }
    return;
  }
  for (const { id, config } of recipients) {
    try {
      await sendDailyReport(id, config, period);
      alreadySent.add(id);
      saved.dailyReportSentTo = [...alreadySent];
      writeState(saved);
    } catch (error) {
      console.error(`Автоотчёт для ${id}:`, error);
    }
  }
}

async function pollingLoop() {
  console.log(`Telegram revenue bot запущен. Разрешено сотрудников: ${allowedUsers.size}`);
  while (!stopping) {
    try {
      await telegram("deleteWebhook", { drop_pending_updates: false });
      await telegram("setMyCommands", {
        commands: [{ command: "start", description: "Открыть главное меню" }],
      });
      await telegram("setChatMenuButton", { menu_button: { type: "commands" } });
      break;
    } catch (error) {
      console.error("Инициализация Telegram:", error.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  while (!stopping) {
    try {
      const updates = await telegram("getUpdates", {
        offset,
        timeout: 45,
        allowed_updates: ["message", "callback_query"],
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        await handleUpdate(update);
      }
    } catch (error) {
      console.error("Ошибка polling:", error);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

const initialAccess = readAccessState();
const settingsMigrated = migrateTelegramSettings(initialAccess, configuredAllowedUsers, adminUsers);
const gagarinaMigrated = migrateGagarinaAccess(initialAccess);
if (settingsMigrated || gagarinaMigrated) writeAccessState(initialAccess);
loadApprovedUsers();

if (process.argv.includes("--pdf-smoke") || process.argv.includes("--pdf-smoke-single")) {
  const singleDaySmoke = process.argv.includes("--pdf-smoke-single");
  const weatherSmoke = process.argv.find((value) => value.startsWith("--weather="))?.slice(10);
  const smokePeriod = singleDaySmoke
    ? { from: "2026-07-28", to: "2026-07-28", label: "Тест" }
    : { from: "2026-07-01", to: "2026-07-31", label: "Тест" };
  const smokeComparisonMode = process.argv.includes("--compare-year") ? "year" : "previous";
  const sample = {
    period: smokePeriod,
    comparison: comparisonPeriod(smokePeriod, smokeComparisonMode),
    comparisonMode: smokeComparisonMode,
    restaurant: null,
    kind: "all",
    weather: weatherSmoke || "🌤 НН: переменная облачность, +24,8°C · ☀️ Дз: ясно, +25,1°C",
    current: {
      total: 12_345_678,
      returns: 45_600,
      restaurants: Array.from({ length: 18 }, (_, index) => ({
        name: `Ресторан «Тестовый» № ${index + 1}`,
        revenue: 500_000 - index * 5_125,
        returns: 1_000 + index,
      })),
    },
    previous: { total: 11_500_000, returns: 40_000, restaurants: [] },
  };
  const directory = path.join(process.cwd(), "tmp", "pdfs");
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(
    directory,
    singleDaySmoke ? "telegram_revenue_single_smoke.pdf" : "telegram_revenue_smoke.pdf",
  );
  fs.writeFileSync(target, await pdfBuffer(sample));
  console.log(target);
} else {
  const resendJobs = createResendJobs({
    file: path.join(process.cwd(), '.manual-resend-job.json'),
    refresh: date => refreshForResend({ date, supabaseUrl, serviceKey, backupDirectory: path.join(process.cwd(), 'manual-refresh-backups') }),
    recipients: () => { loadApprovedUsers(); return mailingRecipients().filter(r => r.config.enabled && hasSalesAccess(r.id)).map(r => r.id); },
    send: async (id, date) => {
      loadApprovedUsers(); const config = mailingRecord(readAccessState(), id);
      if (!config.enabled || !hasSalesAccess(id)) return false;
      const data = await reportData({ from: date, to: date }, null, config.kind, config.excludedRestaurants, 'previous', id);
      const bytes = await pdfBuffer(data);
      await sendDocument(id, bytes, `revenue_${date}_corrected.pdf`, `Исправленный отчёт за ${formatDate(date)}\n${reportText(data).split('\n').slice(0, 7).join('\n')}`);
      return true;
    },
  });
  const settingsServer = startSettingsServer({
    resendJobs,
    supabaseUrl, serviceKey, readState: readAccessState, writeState: writeAccessState,
    adminIds: adminUsers, defaultTime: autoReportTime, catalog: settingsCatalog,
    onChange: () => { loadApprovedUsers(); sessions.clear(); },
  });
  setInterval(() => maybeSendAutomaticReport().catch(console.error), 60_000).unref();
  maybeSendAutomaticReport().catch(console.error);
  process.on("SIGINT", () => { stopping = true; settingsServer.close(); });
  process.on("SIGTERM", () => { stopping = true; settingsServer.close(); });
  await pollingLoop();
}
