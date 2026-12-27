import http from "node:http";
import { createHash } from "node:crypto";

export const closedSalesAccess = () => ({ mode: "limited", restaurants: [], warehouseIds: [] });
export const disabledMailing = () => ({ enabled: false, kind: "all", excludedRestaurants: [] });

export function userRevision(state, id) {
  return createHash("sha256").update(JSON.stringify([
    state.users?.[id] || null, state.mailing?.users?.[id] || null,
  ])).digest("hex");
}

export function migrateTelegramSettings(state, configuredIds, adminIds) {
  if (state.settingsVersion === 1) return false;
  state.users ||= {};
  state.mailing ||= {};
  state.mailing.users ||= {};
  for (const id of new Set([...configuredIds, ...adminIds])) {
    state.users[id] ||= { id, status: "approved" };
  }
  for (const record of Object.values(state.users)) {
    if (record.status === "approved" || adminIds.has(Number(record.id))) {
      // Preserve the effective permissions of existing approved users.
      record.salesAccess ||= { mode: "all", restaurants: [], warehouseIds: [] };
    } else record.salesAccess ||= closedSalesAccess();
    state.mailing.users[record.id] ||= adminIds.has(Number(record.id))
      ? { ...disabledMailing(), enabled: true } : disabledMailing();
  }
  state.settingsVersion = 1;
  return true;
}

// Before merging the two historical group names, preserve exactly the columns
// an existing restricted employee could read. The IDs below are the two
// verified source warehouses, not new permissions. Future restaurant-level
// selections from the unified catalog intentionally cover the entire restaurant.
export function migrateGagarinaAccess(state) {
  if (state.gagarinaGroupingVersion === 1) return false;
  const kitchenAlias = "Самурай, Гагарина 224А";
  const canonical = "Самурай, Гагарина, 224А";
  for (const record of Object.values(state.users || {})) {
    const scope = record.salesAccess;
    if (scope?.mode !== "limited" || !Array.isArray(scope.restaurants)) continue;
    const hasKitchen = scope.restaurants.includes(kitchenAlias);
    const hasBar = scope.restaurants.includes(canonical);
    if (!hasKitchen && !hasBar) continue;
    scope.restaurants = scope.restaurants.filter(name => name !== kitchenAlias && name !== canonical);
    if (hasKitchen && hasBar) {
      scope.restaurants.push(canonical);
    } else {
      scope.warehouseIds = [...new Set([...(scope.warehouseIds || []), hasKitchen ? "1252266" : "1249916"])];
    }
  }
  // A restaurant excluded from a mailing stays excluded after the names merge.
  for (const mailing of Object.values(state.mailing?.users || {})) {
    if (Array.isArray(mailing.excludedRestaurants)) {
      mailing.excludedRestaurants = [...new Set(mailing.excludedRestaurants.map(name =>
        name === kitchenAlias ? canonical : name))];
    }
  }
  state.gagarinaGroupingVersion = 1;
  return true;
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function stringList(value) {
  if (!Array.isArray(value) || value.length > 1000 ||
      value.some((item) => typeof item !== "string" || !item || item.length > 300)) {
    fail(400, "Проверьте выбранные рестораны и склады");
  }
  return [...new Set(value)];
}

export function settingsSnapshot(state, adminIds, defaultTime) {
  return {
    time: state.mailing?.time || defaultTime,
    newUserRevision: userRevision({ users: {}, mailing: {} }, 0),
    users: Object.values(state.users || {}).map((record) => ({
      id: Number(record.id), firstName: record.firstName || "", lastName: record.lastName || "",
      displayName: record.displayName || "",
      username: record.username || "", status: adminIds.has(Number(record.id)) ? "approved" : record.status,
      admin: adminIds.has(Number(record.id)),
      salesAccess: record.salesAccess || closedSalesAccess(),
      mailing: state.mailing?.users?.[record.id] || disabledMailing(),
      revision: userRevision(state, record.id),
    })).sort((a, b) => (a.status === "pending" ? -1 : 0) - (b.status === "pending" ? -1 : 0) || a.id - b.id),
  };
}

export function applySettingsUpdate(state, body, adminIds, actor) {
  if (body.action === "time") {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time || "")) fail(400, "Введите время ЧЧ:ММ по Москве");
    if (body.previousTime !== (state.mailing?.time || body.defaultTime)) fail(409, "Время уже изменилось. Обновите настройки");
    state.mailing ||= {};
    state.mailing.time = body.time;
  } else if (body.action === "user") {
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id <= 0) fail(400, "Проверьте Telegram ID");
    if (body.revision !== userRevision(state, id)) fail(409, "Карточка уже изменилась. Обновите список и повторите");
    if (body.displayName !== undefined && (typeof body.displayName !== "string" ||
        body.displayName.trim().length > 120 || /[\r\n\x00-\x1f]/.test(body.displayName))) {
      fail(400, "Имя должно быть одной строкой, не более 120 символов");
    }
    if (!["approved", "pending", "rejected", "revoked"].includes(body.status)) fail(400, "Проверьте статус доступа");
    const scope = body.salesAccess;
    if (!scope || !["all", "limited"].includes(scope.mode)) fail(400, "Проверьте доступ к продажам");
    const salesAccess = { mode: scope.mode, restaurants: stringList(scope.restaurants), warehouseIds: stringList(scope.warehouseIds) };
    const mailing = body.mailing;
    if (!mailing || typeof mailing.enabled !== "boolean" || !["all", "kitchen", "bar"].includes(mailing.kind)) fail(400, "Проверьте настройки рассылки");
    const excludedRestaurants = stringList(mailing.excludedRestaurants);
    const isAdmin = adminIds.has(id);
    const status = isAdmin ? "approved" : body.status;
    if (isAdmin && (body.status !== "approved" || scope.mode !== "all")) fail(400, "Доступ администратора изменить нельзя");
    if (mailing.enabled && (status !== "approved" ||
        (!isAdmin && scope.mode === "limited" && !salesAccess.restaurants.length && !salesAccess.warehouseIds.length))) {
      fail(400, "Сначала разрешите доступ к продажам, затем включите рассылку");
    }
    state.users ||= {};
    state.mailing ||= {};
    state.mailing.users ||= {};
    state.users[id] = {
      ...state.users[id], id, status, salesAccess,
      ...(body.displayName === undefined ? {} : { displayName: body.displayName.trim() }),
      decidedAt: new Date().toISOString(), decidedBy: actor,
    };
    state.mailing.users[id] = { ...state.mailing.users[id], enabled: mailing.enabled, kind: mailing.kind, excludedRestaurants };
  } else fail(400, "Неизвестная настройка");
  return state;
}

export function createSettingsHandler({ supabaseUrl, serviceKey, readState, writeState, adminIds,
  defaultTime, catalog, resendJobs, onChange = () => {}, ownerEmail = "soltnar@gmail.com", fetchImpl = fetch }) {
  const origins = new Set(["https://soltnar.github.io", "https://viruchki.ilgp.ru", "https://ilgp.ru"]);
  return async (req, res) => {
    const origin = req.headers.origin;
    const headers = {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", Vary: "Origin",
    };
    if (origins.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
    const send = (status, data) => { res.writeHead(status, headers); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/api/telegram-settings") return send(404, { error: "Не найдено" });
      if (origin && !origins.has(origin)) return send(403, { error: "Недопустимый источник запроса" });
      if (req.method === "OPTIONS") {
        headers["Access-Control-Allow-Headers"] = "authorization, content-type";
        headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
        return send(200, { ok: true });
      }
      if (!["GET", "POST"].includes(req.method)) return send(405, { error: "Метод не поддерживается" });
      const authorization = req.headers.authorization || "";
      if (!authorization.startsWith("Bearer ") || authorization.length > 8192) return send(401, { error: "Войдите через Google" });
      const auth = await fetchImpl(`${supabaseUrl}/auth/v1/user`, {
        headers: { authorization, apikey: serviceKey }, signal: AbortSignal.timeout(10_000),
      });
      if (!auth.ok) return send(auth.status === 401 || auth.status === 403 ? 401 : 503, { error: "Не удалось подтвердить сессию" });
      const user = await auth.json();
      if (String(user.email || "").toLowerCase() !== ownerEmail || !user.email_confirmed_at ||
          !user.identities?.some((identity) => identity.provider === "google")) {
        return send(403, { error: "Настройки Telegram доступны только владельцу" });
      }
      if (req.method === "GET") {
        if (url.searchParams.get("action") === "resend-status") return send(200, { job: resendJobs?.status() || null });
        if (url.searchParams.get("action") === "catalog") return send(200, await catalog());
        return send(200, settingsSnapshot(readState(), adminIds, defaultTime));
      }
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 64_000) fail(413, "Слишком большой запрос");
      }
      let body;
      try { body = JSON.parse(raw); } catch { fail(400, "Некорректный запрос"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "Некорректный запрос");
      if (body.action === 'resend') {
        if (!resendJobs) fail(503, 'Повторная отправка пока недоступна');
        return send(202, { job: resendJobs.start(body.date, body.requestId) });
      }
      const state = readState();
      applySettingsUpdate(state, { ...body, defaultTime }, adminIds, user.id);
      writeState(state);
      onChange();
      return send(200, settingsSnapshot(state, adminIds, defaultTime));
    } catch (error) {
      if (!error.status) console.error("Telegram settings:", error.message);
      return send(error.status || 503, { error: error.status ? error.message : "Настройки временно недоступны" });
    }
  };
}

export function startSettingsServer(options) {
  const server = http.createServer(createSettingsHandler(options));
  server.requestTimeout = 20_000;
  server.headersTimeout = 15_000;
  server.listen(Number(process.env.TELEGRAM_SETTINGS_PORT || 4187), "127.0.0.1", () => {
    console.log("Telegram settings API: listening on loopback");
  });
  return server;
}
