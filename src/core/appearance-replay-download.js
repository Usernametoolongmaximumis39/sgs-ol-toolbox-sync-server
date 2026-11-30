import { MAX_FILE_BYTES } from '../shared/replay-file.js';

async function responseBytes(response, limit) {
  if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) return null;
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function downloadAppearanceReplay(win, connection, gameId, signal, current) {
  if (!current() || !/^[1-9]\d{0,19}$/.test(gameId)) return null;
  // Use the same official replay lookup as the stock seven-day history window.
  const url = new URL('https://ol-video.sanguosha.com/api/video/getRecord');
  url.search = new URLSearchParams({ account: connection.account, gameid: gameId, ticket: '1', area: String(connection.area) });
  const options = { signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' };
  const metadata = await responseBytes(await win.fetch(url.href, options), 65536);
  if (!metadata || !current()) return null;
  const reply = JSON.parse(new TextDecoder().decode(metadata));
  if (reply?.code !== 0 && reply?.code !== '0' || typeof reply.data?.record_url !== 'string') return null;
  const replay = new URL(reply.data.record_url);
  if (replay.origin !== 'https://olgamevideofile.sanguosha.com' || replay.username || replay.password) return null;
  return responseBytes(await win.fetch(replay.href, options), MAX_FILE_BYTES);
}
