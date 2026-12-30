import crypto from "node:crypto";

const PUSHER_TIMEOUT_MS = 2500;
const SOCKET_ID_PATTERN = /^\d+\.\d+$/;

const getPusherConfig = () => {
  const appId = process.env.PUSHER_APP_ID?.trim();
  const key = process.env.PUSHER_KEY?.trim();
  const secret = process.env.PUSHER_SECRET?.trim();
  const cluster = (process.env.PUSHER_CLUSTER?.trim() || "eu").toLowerCase();
  if (!appId || !key || !secret) return null;
  return { appId, key, secret, cluster };
};

export const isPusherConfigured = () => Boolean(getPusherConfig());

/** Signs a private Pusher Channels subscription token using HMAC-SHA256. */
export const authorizePrivateChannel = (socketId, channelName) => {
  const config = getPusherConfig();
  if (!config) return null;
  if (!SOCKET_ID_PATTERN.test(String(socketId || "")) || !String(channelName || "").startsWith("private-")) {
    return null;
  }
  const signature = crypto
    .createHmac("sha256", config.secret)
    .update(`${socketId}:${channelName}`)
    .digest("hex");
  return { auth: `${config.key}:${signature}` };
};

/**
 * Triggers an event on one or more Pusher channels using the signed REST API v1.
 * Gracefully no-ops when Pusher credentials are not yet configured and never throws on transient network failure.
 */
export const triggerPusherEvent = async (channels, eventName, payload, { fetchImpl = fetch } = {}) => {
  const config = getPusherConfig();
  const channelList = (Array.isArray(channels) ? channels : [channels]).filter(Boolean);
  if (!config || channelList.length === 0) return false;

  const body = JSON.stringify({
    name: eventName,
    channels: channelList,
    data: JSON.stringify(payload),
  });
  const bodyMd5 = crypto.createHash("md5").update(body, "utf8").digest("hex");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const query = `auth_key=${config.key}&auth_timestamp=${timestamp}&auth_version=1.0&body_md5=${bodyMd5}`;
  const path = `/apps/${encodeURIComponent(config.appId)}/events`;
  const signature = crypto
    .createHmac("sha256", config.secret)
    .update(`POST\n${path}\n${query}`)
    .digest("hex");
  const url = `https://api-${encodeURIComponent(config.cluster)}.pusher.com${path}?${query}&auth_signature=${signature}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PUSHER_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
};
