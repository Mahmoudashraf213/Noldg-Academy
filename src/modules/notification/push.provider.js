import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import { prisma } from "../../../db/index.js";
import { localizePushNotification } from "./push-i18n.js";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const FCM_REQUEST_TIMEOUT_MS = 4000;
const pushContextStorage = new AsyncLocalStorage();

let cachedAccount;
let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;

const parseServiceAccount = () => {
  if (cachedAccount !== undefined) return cachedAccount;
  try {
    const rawInline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
    const rawPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim();
    let jsonText = null;
    if (rawInline) {
      jsonText = rawInline.startsWith("{")
        ? rawInline
        : Buffer.from(rawInline, "base64").toString("utf8");
    } else if (rawPath && fs.existsSync(rawPath)) {
      jsonText = fs.readFileSync(rawPath, "utf8");
    }
    if (!jsonText) {
      cachedAccount = null;
      return null;
    }
    const parsed = JSON.parse(jsonText);
    if (
      typeof parsed?.project_id === "string" &&
      typeof parsed?.client_email === "string" &&
      typeof parsed?.private_key === "string"
    ) {
      cachedAccount = {
        projectId: parsed.project_id,
        clientEmail: parsed.client_email,
        privateKey: parsed.private_key,
      };
      return cachedAccount;
    }
  } catch {
    // Malformed credentials fall back safely to no-op mode.
  }
  cachedAccount = null;
  return null;
};

export const resetPushProviderCache = () => {
  cachedAccount = undefined;
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
};

export const isPushConfigured = () => Boolean(parseServiceAccount());

const toBase64Url = (input) =>
  Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

const createSignedServiceAccountJwt = (account) => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = toBase64Url(
    JSON.stringify({
      iss: account.clientEmail,
      scope: FCM_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signingInput = `${header}.${claimSet}`;
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(signingInput)
    .end()
    .sign(account.privateKey);
  return `${signingInput}.${toBase64Url(signature)}`;
};

const getGoogleAccessToken = async (account, fetchImpl = fetch) => {
  if (cachedAccessToken && Date.now() + TOKEN_REFRESH_BUFFER_MS < cachedAccessTokenExpiresAt) {
    return cachedAccessToken;
  }
  const assertion = createSignedServiceAccountJwt(account);
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    throw new Error(`FCM OAuth token exchange failed with status ${response.status}`);
  }
  const payload = await response.json();
  cachedAccessToken = payload.access_token;
  cachedAccessTokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return cachedAccessToken;
};

const stringifyDataMap = (data = {}) => {
  const result = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    result[String(key)] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return result;
};

const isDeadFcmTokenError = (status, errorPayload) => {
  if (status === 404) return true;
  const details = errorPayload?.error?.details;
  if (Array.isArray(details)) {
    return details.some((item) => item?.errorCode === "UNREGISTERED");
  }
  return errorPayload?.error?.status === "NOT_FOUND";
};

// Dispatches FCM HTTP v1 push notifications to registered devices for the target users.
// Cleanly no-ops when Firebase credentials are not configured in the environment.
export const sendPushToUsers = async (
  { userIds = [], title, body, type, entityId, data = {}, tokenWhere },
  { fetchImpl = fetch, db = prisma } = {},
) => {
  const account = parseServiceAccount();
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
  if (!account || uniqueUserIds.length === 0) {
    return { configured: Boolean(account), sent: 0, failed: 0, pruned: 0 };
  }

  const tokens = await db.devicePushToken.findMany({
    where: {
      userId: { in: uniqueUserIds },
      ...(tokenWhere && typeof tokenWhere === "object" ? tokenWhere : {}),
    },
    select: { id: true, token: true, locale: true },
  });
  if (tokens.length === 0) {
    return { configured: true, sent: 0, failed: 0, pruned: 0 };
  }

  const accessToken = await getGoogleAccessToken(account, fetchImpl);
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`;
  const dataPayload = stringifyDataMap({
    ...data,
    ...(type ? { type } : {}),
    ...(entityId ? { entityId } : {}),
  });

  let sent = 0;
  let failed = 0;
  const deadTokenIds = [];

  for (const row of tokens) {
    try {
      const localized = localizePushNotification({ type, title, body, locale: row.locale });
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token: row.token,
            notification: { title: localized.title, body: localized.body },
            data: dataPayload,
            android: {
              priority: "high",
              notification: {
                channel_id: "noldg_default",
                sound: "default",
                default_vibrate_timings: true,
              },
            },
            apns: {
              payload: {
                aps: {
                  sound: "default",
                },
              },
            },
          },
        }),
      });
      if (response.ok) {
        sent += 1;
      } else {
        failed += 1;
        const errJson = await response.json().catch(() => null);
        if (isDeadFcmTokenError(response.status, errJson)) {
          deadTokenIds.push(row.id);
        }
      }
    } catch {
      failed += 1;
    }
  }

  if (deadTokenIds.length > 0) {
    await db.devicePushToken.deleteMany({ where: { id: { in: deadTokenIds } } }).catch(() => {});
  }

  return { configured: true, sent, failed, pruned: deadTokenIds.length };
};

export const runWithPushContext = (fn) =>
  pushContextStorage.run({ pushes: [], hasCourseFanout: false }, fn);

export const hasPendingPushWork = () => {
  const ctx = pushContextStorage.getStore();
  if (!ctx) return false;
  return Boolean(ctx.hasCourseFanout || (isPushConfigured() && ctx.pushes.length > 0));
};

export const markCourseFanoutQueued = () => {
  const ctx = pushContextStorage.getStore();
  if (ctx) ctx.hasCourseFanout = true;
};

export const schedulePushDispatch = (payload) => {
  if (!isPushConfigured() || !payload?.userIds?.length) return;
  const ctx = pushContextStorage.getStore();
  if (ctx) {
    ctx.pushes.push(payload);
    return;
  }
  setImmediate(() => {
    void sendPushToUsers(payload).catch(() => {});
  });
};

// Flushes all queued push notifications & course fanout rows before a Vercel serverless response closes.
export const flushPendingPushDispatches = async ({ runCourseFanout } = {}) => {
  const ctx = pushContextStorage.getStore();
  if (!ctx) return;

  const deadline = Date.now() + FCM_REQUEST_TIMEOUT_MS;
  if (ctx.hasCourseFanout && typeof runCourseFanout === "function") {
    ctx.hasCourseFanout = false;
    for (let step = 0; step < 5 && Date.now() < deadline; step += 1) {
      const processed = await runCourseFanout().catch(() => false);
      if (!processed) break;
    }
  }

  if (!isPushConfigured() || ctx.pushes.length === 0) return;
  const queued = ctx.pushes.splice(0, ctx.pushes.length);
  await Promise.race([
    Promise.allSettled(queued.map((item) => sendPushToUsers(item))),
    new Promise((resolve) => setTimeout(resolve, Math.max(500, deadline - Date.now()))),
  ]);
};
