// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from sogud/mygo-cloudmusic (originally egoist/mygo-cloudmusic).
// See THIRD_PARTY_NOTICES.md for the source revision and scope of the port.
// MyGo Music supplies host and fetch; this module has no Node dependencies.

const SITE = "https://music.163.com";
const EAPI = "https://interfacepc.music.163.com";
// Protocol key shared by the upstream client, not a user's credential.
const EAPI_KEY = "e82ckenh8dichen8";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
// Keep the HTTP User-Agent paired with the Windows desktop EAPI header and
// interfacepc host to avoid NetEase -460 risk-control rejections on playback.
const EAPI_CLIENT = {
  osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
  os: "pc",
  appver: "3.1.17.204416",
  versioncode: "140",
  resolution: "1920x1080",
  channel: "netease",
};
const EAPI_UA = `Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/${EAPI_CLIENT.appver}`;
const PAGE_SIZE = 30;
const PLAYLIST_LIMIT = 1000;
const PRIVATE_RADAR = "3136952023";
const COOKIE_NAMES = ["MUSIC_U", "__csrf", "NMTID"];

// MyGo 0.1.6 loads a module while holding the storage mutex. Host calls must
// happen inside an exported action, never during module initialization.
let session = null;
let epoch = 0;
let profileCheckedAt = 0;
let likedCache = null;
let likedRevision = 0;
const likedPrograms = new Set();
const pendingReads = new Map();
const pendingWrites = new Map();
const pendingStreams = new Map();
let discoveryCovers = null;
let discoveryArt = null;
let pendingCoverPool = null;
const dailyCategoryByTag = new Map();
const dailyTagOfficialCovers = new Map();
let lastDailyServerDay = null;
let heartState = null;
let pendingHeart = null;
let commentSnapshot = null;

function currentSession() {
  if (!session) session = host.storage.get("session") || { cookies: {}, profile: null };
  return session;
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function idOf(value) {
  const id = String(value);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) {
    throw new Error("无效的网易云音乐 ID");
  }
  return id;
}

function pageOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function secureURL(value) {
  return typeof value === "string" ? value.replace(/^http:\/\//, "https://") : "";
}

// MyGo Music 0.1.20+ replaces {size} (including URL-encoded braces) with the
// pixels needed by each view. Ask NetEase's image CDN to resize before the
// download, instead of fetching and decoding an original for a small row.
function artworkURL(value) {
  const picture = secureURL(value);
  if (!picture) return "";
  try {
    const url = new URL(picture);
    if (url.protocol !== "https:" || !/^p\d+\.music\.126\.net$/.test(url.hostname) ||
        url.port || url.username || url.password) return picture;
    // Strip NetEase CDN imageView/watermark pipelines so radar/dynamic covers
    // return the clean base artwork and support MyGo's {size}y{size} resizing.
    if (url.searchParams.has("imageView") || url.searchParams.has("watermark") ||
        /(?:^|[?&|]|%7c)watermark(?:[=&|]|%7c|$)/i.test(url.search)) {
      url.search = "";
    }
    // Set just the resize parameter, preserving other query values and the
    // fragment. Audio and external image services keep their original URLs.
    url.searchParams.set("param", "{size}y{size}");
    return url.toString();
  } catch {
    return picture;
  }
}

function usableCoverURL(value) {
  const url = artworkURL(value);
  return url && !/emptyPlaylist\.png/i.test(url) ? url : "";
}

function deviceID() {
  let id = host.storage.get("deviceId");
  if (!id) {
    // This is an install identifier, never a credential or encryption key.
    id = Array.from({ length: 52 }, () => Math.floor(Math.random() * 16).toString(16)).join("").toUpperCase();
    host.storage.set("deviceId", id);
  }
  return id;
}

function cookieHeader(cookies) {
  return COOKIE_NAMES.filter((key) => cookies[key]).map((key) => `${key}=${cookies[key]}`).join("; ");
}

function acceptCookies(response, cookies) {
  // moejs supplies getSetCookie(): do not split a combined header on commas,
  // because an Expires attribute itself contains a comma.
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";", 1)[0];
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator).trim();
    if (separator < 1 || !COOKIE_NAMES.includes(name)) continue;
    const value = pair.slice(separator + 1);
    const maxAge = /;\s*max-age\s*=\s*(-?\d+)/i.exec(line);
    const expires = /;\s*expires\s*=\s*([^;]+)/i.exec(line);
    const expired = maxAge ? Number(maxAge[1]) <= 0 : expires && Date.parse(expires[1]) <= Date.now();
    if (!value || expired) delete cookies[name];
    else cookies[name] = value;
  }
}

function persistSession() {
  if (session.cookies.MUSIC_U) host.storage.set("session", session);
  else host.storage.remove("session");
}

function resetSessionState() {
  epoch++;
  profileCheckedAt = 0;
  likedCache = null;
  likedPrograms.clear();
  pendingReads.clear();
  pendingWrites.clear();
  pendingStreams.clear();
  pageCache.clear();
  discoveryCovers = null;
  discoveryArt = null;
  pendingCoverPool = null;
  dailyCategoryByTag.clear();
  dailyTagOfficialCovers.clear();
  lastDailyServerDay = null;
  heartState = null;
  pendingHeart = null;
  commentSnapshot = null;
}

function clearSession() {
  resetSessionState();
  session = { cookies: {}, profile: null };
  host.storage.remove("session");
}

function acceptResponseCookies(response, activeSession) {
  const wasSignedIn = !!activeSession.cookies.MUSIC_U;
  const before = cookieHeader(activeSession.cookies);
  acceptCookies(response, activeSession.cookies);
  if (activeSession === session) {
    if (wasSignedIn && !activeSession.cookies.MUSIC_U) {
      clearSession();
      throw fail("signIn", "网易云登录状态已失效，请重新登录");
    }
    if (activeSession.cookies.MUSIC_U && cookieHeader(activeSession.cookies) !== before) persistSession();
  }
}

async function request(path, params = {}, options = {}) {
  const activeSession = options.session || currentSession();
  const startedEpoch = epoch;
  let url;
  const headers = { "User-Agent": UA, Referer: `${SITE}/` };
  if (options.headers) {
    for (const [rawKey, value] of Object.entries(options.headers)) {
      const key = String(rawKey).trim();
      if (key && value != null && !/^(cookie|content-type|user-agent|referer|host|origin|authorization|proxy-authorization|content-length|transfer-encoding)$/i.test(key)) {
        headers[key] = String(value);
      }
    }
  }
  const init = { headers, redirect: "error" };
  if (options.eapi) {
    const now = Date.now();
    const header = {
      ...EAPI_CLIENT,
      deviceId: deviceID(),
      mobilename: "",
      buildver: String(Math.floor(now / 1000)),
      requestId: `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`,
      __csrf: "",
      ...activeSession.cookies,
    };
    const text = JSON.stringify({ ...params, header, e_r: false });
    const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
    const encrypted = host.crypto.aesEcbEncrypt(EAPI_KEY, `${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`);
    url = EAPI + path.replace(/^\/api\//, "/eapi/");
    init.method = "POST";
    init.body = `params=${encrypted.toUpperCase()}`;
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers["User-Agent"] = EAPI_UA;
    headers.Cookie = Object.keys(header).map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(header[key])}`).join("; ");
  } else {
    url = SITE + path;
    if (options.form !== undefined) {
      init.method = "POST";
      init.body = options.form;
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      const query = new URLSearchParams(params).toString();
      if (query) url += `?${query}`;
    }
    const cookie = cookieHeader(activeSession.cookies);
    if (cookie) headers.Cookie = cookie;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  init.signal = controller.signal;
  let response, body;
  try {
    response = await fetch(url, init);
    if (!response.ok) {
      const error = new Error(`网易云请求失败（HTTP ${response.status}）`);
      error.httpStatus = response.status;
      throw error;
    }
    body = await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("网易云请求超时，请稍后重试");
    // Never put response bodies, request headers or login cookies in errors.
    if (response && !response.ok) throw error;
    if (response) throw new Error("网易云返回的响应无法解析，请稍后重试");
    throw new Error("无法读取网易云音乐，请检查网络及系统代理后重试");
  } finally {
    clearTimeout(timer);
  }
  if (startedEpoch !== epoch) throw new Error("账号状态已改变，请重试");
  if (!body || typeof body !== "object") throw new Error("网易云返回了无效数据");
  const code = Number(body.code);
  const allowed = options.codes || [200];
  if (!allowed.includes(code)) {
    // Content access can be forbidden while the account is still signed in.
    if (code === 401 && options.keepSession) {
      acceptResponseCookies(response, activeSession);
      throw fail("unavailable", "当前账号无权访问该内容");
    }
    if ([301, 302, 401].includes(code)) {
      if (activeSession === session) clearSession();
      throw fail("signIn", "请重新登录网易云音乐");
    }
    if (code === 460 || code === -460) {
      // A refused response can still renew NMTID. Keep the server's cookie
      // update for the same device/account retry, including session expiry.
      acceptResponseCookies(response, activeSession);
      const error = new Error(`网易云暂时拒绝了请求（${code}），请稍后重试`);
      error.neteaseCode = code;
      throw error;
    }
    if (code === 405) {
      const error = new Error("网易云暂时限制了请求，请稍后再试");
      error.neteaseCode = 405;
      throw error;
    }
    throw new Error(`网易云接口返回错误（${Number.isFinite(code) ? code : "未知"}）`);
  }
  acceptResponseCookies(response, activeSession);
  return body;
}

const eapi = (path, params, options = {}) => request(path, params, { ...options, eapi: true });

function toArtist(artist = {}) {
  const result = { id: String(artist.id || ""), name: artist.name || "", imageUrl: artworkURL(artist.img1v1Url || artist.picUrl) };
  if (artist.followed !== undefined) result.following = !!artist.followed;
  return result;
}

function toAlbum(album = {}) {
  const date = Number(album.publishTime);
  return {
    id: String(album.id || ""), name: album.name || "", imageUrl: artworkURL(album.picUrl),
    artists: (album.artists || (album.artist ? [album.artist] : [])).map(toArtist),
    released: date > 0 ? new Date(date).toISOString().slice(0, 10) : "",
  };
}

function toTrack(track) {
  const privilege = track.privilege;
  return {
    id: String(track.id), name: track.name || "",
    artists: (track.ar || track.artists || []).map(toArtist),
    album: toAlbum(track.al || track.album), duration: track.dt || track.duration || 0,
    url: `${SITE}/song?id=${track.id}`,
    unavailable: privilege ? privilege.st < 0 || privilege.pl <= 0 : track.fee === 1 || track.fee === 4,
  };
}

function toPlaylist(playlist) {
  return {
    id: String(playlist.id), name: playlist.name || "",
    imageUrl: artworkURL(playlist.coverImgUrl || playlist.picUrl),
    description: playlist.description || playlist.copywriter || "", owner: playlist.creator?.nickname || "",
    trackCount: playlist.trackCount || 0, saved: !!playlist.subscribed,
    fixed: Number(playlist.specialType) === 5,
    mine: !!session?.profile && String(playlist.creator?.userId) === session.profile.id,
  };
}

function toShow(show) {
  const result = {
    id: String(show.id), name: show.name || "", imageUrl: artworkURL(show.picUrl),
    description: show.desc || "", publisher: show.dj?.nickname || "",
    episodeCount: show.programCount || 0, subscribed: !!show.subed,
  };
  const publisherID = validNumericID(show.dj?.userId);
  if (publisherID) result.publisherPage = `dj:${publisherID}`;
  return result;
}

function toEpisode(program, show) {
  const programID = idOf(program.id);
  const audioID = program.mainSong?.id ? idOf(program.mainSong.id) : null;
  const published = new Date(Number(program.createTime));
  return {
    // Keep the program ID for comments and the audio ID for playback. Missing
    // audio stays visible so the host's next offset still counts this episode.
    id: `program:${programID}${audioID ? ":" + audioID : ""}`,
    name: program.name || "", showId: String(show.id),
    artists: show.dj?.nickname ? [{ id: "", name: show.dj.nickname }] : [],
    album: { id: "", name: show.name || "", imageUrl: artworkURL(program.coverUrl || show.picUrl) },
    duration: program.duration || program.mainSong?.duration || 0,
    description: program.description || "",
    published: published.getTime() > 0 ? published.toISOString().slice(0, 10) : "",
    url: `${SITE}/program?id=${programID}`, unavailable: !audioID,
  };
}

function trackIdentity(value) {
  const match = /^program:(\d+)(?::(\d+))?$/.exec(String(value));
  if (match) {
    const program = idOf(match[1]);
    return { program, audio: match[2] ? idOf(match[2]) : null, thread: `A_DJ_1_${program}` };
  }
  const audio = idOf(value);
  return { audio, thread: `R_SO_4_${audio}` };
}

const NETEASE_EMOJIS = {
  大笑: "😄", 可爱: "😊", 憨笑: "😁", 色: "😍", 亲亲: "😘", 惊恐: "😱",
  流泪: "😢", 亲: "😗", 呆: "😐", 哀伤: "😞", 呲牙: "😬", 吐舌: "😜",
  撇嘴: "😒", 怒: "😠", 奸笑: "😏", 汗: "😓", 痛苦: "😖", 惶恐: "😨",
  生病: "🤒", 口罩: "😷", 大哭: "😭", 晕: "😵", 发怒: "😡", 开心: "😃",
  鬼脸: "😝", 皱眉: "😟", 流感: "🤧", 爱心: "❤️", 心碎: "💔", 钟情: "💘",
  星星: "⭐", 生气: "💢", 便便: "💩", 强: "👍", 弱: "👎", 拜: "🙏",
  牵手: "👫", 跳舞: "💃", 禁止: "🚫", 这边: "👉", 爱意: "💞", 示爱: "💑",
  嘴唇: "💋", 狗: "🐶", 猫: "🐱", 猪: "🐷", 兔子: "🐰", 小鸡: "🐥",
  公鸡: "🐓", 幽灵: "👻", 圣诞: "🎅", 外星: "👽", 钻石: "💎", 礼物: "🎁",
  男孩: "👦", 女孩: "👧", 蛋糕: "🎂", 18: "🔞", 圈: "⭕", 叉: "❌",
  哭哭: "😭", 笑哭: "😂", 捂脸: "🤦", 狗头: "🐶", 星星眼: "🤩", 比心: "🫶",
  裂开: "🫠", 玫瑰: "🌹", 握手: "🤝", 拥抱: "🤗", 鼓掌: "👏", 合十: "🙏",
  祈祷: "🙏", 赞: "👍", 微笑: "🙂", 偷笑: "🤭", 害羞: "😳", 委屈: "🥺",
  惊吓: "😨", 可怜: "🥺", 吐: "🤮", 睡觉: "😴", 发呆: "😶", 思考: "🤔",
  吃瓜: "🍉", 叹气: "😮‍💨",
};

function formatCommentText(text) {
  return String(text || "").replace(/\[([^\[\]]{1,8})\]/g, (raw, name) => NETEASE_EMOJIS[name] || raw);
}

function toComment(comment) {
  const quote = (comment.beReplied || []).map(reply =>
    `${reply.user?.nickname || ""}：${formatCommentText(reply.content)}`).join("\n");
  return {
    id: String(comment.commentId), author: comment.user?.nickname || "",
    avatarUrl: artworkURL(comment.user?.avatarUrl),
    text: formatCommentText(comment.content) + (quote ? `\n\n回复：${quote}` : ""),
    time: comment.time || 0, likes: comment.likedCount || 0, liked: !!comment.liked,
  };
}

// Short-lived caches keep re-opened pages and overlapping lists (daily, radar,
// playlists, albums) from refetching the same song details and page payloads.
// Song privileges depend on the account, so details are cached per session
// object; a sign-in or sign-out always installs a fresh one.
const SONG_CACHE_TTL = 5 * 60 * 1000;
const SONG_CACHE_MAX = 4000;
const PLAYLIST_ORDER_MAX = 100;
const songCaches = new WeakMap();
const playlistOrders = new WeakMap();
const sessionKeys = new WeakMap();
let sessionKeySeed = 0;
const pageCache = new Map();

function sessionKey(activeSession) {
  let key = sessionKeys.get(activeSession);
  if (!key) { key = ++sessionKeySeed; sessionKeys.set(activeSession, key); }
  return key;
}

function invalidateSessionPages(activeSession = currentSession()) {
  const key = sessionKeys.get(activeSession);
  if (!key) return;
  for (const [name, entry] of pageCache) {
    if (entry.sessionKey !== key) continue;
    // Daily tracks carry no library state. Keep them until their edition expires.
    if (entry.key.startsWith("daily:tag:") || entry.key === "browse:daily:categories") continue;
    pageCache.delete(name);
  }
}

function playlistOrderMap(activeSession) {
  let map = playlistOrders.get(activeSession);
  if (!map) { map = new Map(); playlistOrders.set(activeSession, map); }
  return map;
}

function rememberPlaylistOrder(activeSession, pid, ids) {
  const key = validNumericID(pid);
  if (!activeSession || !key || !Array.isArray(ids)) return;
  const map = playlistOrderMap(activeSession);
  if (map.has(key)) map.delete(key);
  map.set(key, ids.map(String));
  while (map.size > PLAYLIST_ORDER_MAX) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function forgetPlaylistOrder(activeSession, pid) {
  const key = validNumericID(pid);
  if (!activeSession || !key) return;
  playlistOrders.get(activeSession)?.delete(key);
}

function songCacheFor(activeSession) {
  let cache = songCaches.get(activeSession);
  if (!cache) { cache = new Map(); songCaches.set(activeSession, cache); }
  return cache;
}

// Shares one in-flight or finished result per page and account for `ttl` ms.
// Failures are never kept, so a retry always reaches the network.
function cachedPage(key, ttl, loader) {
  const owner = sessionKey(currentSession());
  const full = `${epoch}|${owner}|${key}`;
  const now = Date.now();
  const hit = pageCache.get(full);
  if (hit && hit.expires > now) return hit.promise;
  const entry = { key, sessionKey: owner, promise: loader(), expires: now + ttl };
  pageCache.set(full, entry);
  if (pageCache.size > 40) {
    for (const [name, value] of pageCache) if (value.expires <= now) pageCache.delete(name);
  }
  entry.promise.catch(() => { if (pageCache.get(full) === entry) pageCache.delete(full); });
  return entry.promise;
}

// Trust complete tracks from daily and playlist responses only. Search
// previews may report stale playback privileges.
function completeSongs(originals, privileges) {
  const byID = new Map((Array.isArray(privileges) ? privileges : []).filter(Boolean).map(p => [String(p.id), p]));
  const complete = new Map();
  for (const song of originals) {
    const id = validNumericID(song?.id);
    if (!id) continue;
    const p = byID.get(id) || song.privilege;
    const artists = song.ar || song.artists;
    const album = song.al || song.album;
    const duration = song.dt || song.duration;
    if (String(p?.id) !== id || !Number.isFinite(p.st) || !Number.isFinite(p.pl) ||
        !song.name || !Array.isArray(artists) || !artists.length || !artists.every(a => a?.name) ||
        !album?.picUrl || !Number.isFinite(duration) || duration <= 0) continue;
    complete.set(id, { ...song, privilege: p });
  }
  return complete;
}

async function songDetails(ids, originals = [], options = {}) {
  if (!ids.length) return [];
  const activeSession = options.session || currentSession();
  const cache = songCacheFor(activeSession);
  const now = Date.now();
  const supplied = options.reuseDetails ? completeSongs(originals, options.privileges) : null;
  const hits = new Map();
  const missingSet = new Set();
  for (const rawId of ids) {
    const key = String(rawId);
    if (hits.has(key) || missingSet.has(key)) continue;
    // A newer permission in a list must supersede a previous cached one.
    const song = supplied?.get(key);
    const hit = song ? { song, at: now } : cache.get(key);
    if (hit && now - hit.at <= SONG_CACHE_TTL) {
      // Refresh LRU position so active entries survive capacity pruning.
      cache.delete(key);
      cache.set(key, hit);
      hits.set(key, hit.song);
    } else {
      if (hit) cache.delete(key);
      missingSet.add(key);
    }
  }
  const missing = [...missingSet];
  const batches = [];
  for (let offset = 0; offset < missing.length; offset += 400) {
    batches.push(missing.slice(offset, offset + 400));
  }
  const results = await Promise.all(batches.map(async (batch) => {
    const data = await eapi("/api/v3/song/detail", { c: JSON.stringify(batch.map((id) => ({ id: Number(idOf(id)) }))) }, options);
    const privileges = new Map((data.privileges || []).map((p) => [String(p.id), p]));
    return (data.songs || []).map((song) => ({ ...song, privilege: privileges.get(String(song.id)) || song.privilege }));
  }));
  for (const song of results.flat()) {
    const key = String(song.id);
    if (!missingSet.has(key)) continue;
    hits.set(key, song);
    cache.delete(key);
    cache.set(key, { song, at: now });
  }
  if (cache.size > SONG_CACHE_MAX) {
    const target = Math.floor(SONG_CACHE_MAX * 0.75);
    for (const name of cache.keys()) {
      if (cache.size <= target) break;
      cache.delete(name);
    }
  }
  const fallback = new Map(originals.filter(Boolean).map((song) => [String(song.id), song]));
  // MyGo advances offset by the number of returned tracks. Keep a slot for
  // every requested ID, including songs removed from the detail response.
  return ids.map((id) => {
    const key = String(id);
    return hits.get(key) || {
      ...(fallback.get(key) || { id, name: "歌曲暂不可用" }),
      privilege: { st: -1, pl: 0 },
    };
  });
}

// Scope in-flight work to a login generation, even while QR login is pending.
async function sharedRead(name, load) {
  const key = `${epoch}:${name}`;
  const pending = pendingReads.get(key) || load();
  pendingReads.set(key, pending);
  try { return await pending; }
  finally { if (pendingReads.get(key) === pending) pendingReads.delete(key); }
}

async function orderedWrite(name, write) {
  const generation = epoch;
  const activeSession = currentSession();
  const key = `${generation}:${name}`;
  const previous = pendingWrites.get(key);
  const run = async () => {
    checkAccountSession(activeSession, generation);
    await requireAccount();
    checkAccountSession(activeSession, generation);
    return write(activeSession, generation);
  };
  const pending = previous ? previous.then(run, run) : run();
  pendingWrites.set(key, pending);
  try { return await pending; }
  finally { if (pendingWrites.get(key) === pending) pendingWrites.delete(key); }
}

async function profileFor(activeSession) {
  const data = await request("/api/nuser/account/get", {}, { session: activeSession });
  const profile = activeSession.cookies.MUSIC_U ? data.profile : null;
  return profile ? { id: String(profile.userId), name: profile.nickname, imageUrl: artworkURL(profile.avatarUrl), page: "me" } : null;
}

export async function account() {
  const activeSession = currentSession();
  if (!activeSession.cookies.MUSIC_U) return null;
  if (activeSession.profile && Date.now() - profileCheckedAt < 60000) {
    return activeSession.profile.page ? activeSession.profile : { ...activeSession.profile, page: "me" };
  }
  const generation = epoch;
  try {
    const profile = await sharedRead("profile", async () => {
      const current = await profileFor(activeSession);
      checkAccountSession(activeSession, generation);
      if (!current) { clearSession(); return null; }
      const changed = JSON.stringify(activeSession.profile) !== JSON.stringify(current);
      activeSession.profile = current;
      profileCheckedAt = Date.now();
      if (changed) persistSession();
      return current;
    });
    if (profile) checkAccountSession(activeSession, generation);
    return profile;
  } catch (error) {
    if (error.code === "signIn") return null;
    throw error;
  }
}

async function requireAccount() {
  const profile = await account();
  if (!profile) throw fail("signIn", "请先扫码登录网易云音乐");
  return profile;
}

export async function signIn() {
  const startedEpoch = ++epoch;
  const pending = { cookies: {}, profile: null };
  host.signInPrompt({ text: "正在生成网易云音乐登录二维码…" });
  const key = await eapi("/api/login/qrcode/unikey", { type: 3 }, { session: pending });
  if (!key.unikey) throw new Error("网易云未返回登录二维码，请稍后重试");
  const qr = `${SITE}/login?codekey=${encodeURIComponent(key.unikey)}`;
  host.signInPrompt({ qr, text: "请用网易云音乐手机 App 扫码，并在手机上确认登录" });
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && startedEpoch === epoch) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (startedEpoch !== epoch) break;
    const result = await eapi("/api/login/qrcode/client/login", { key: key.unikey, type: 3 }, {
      session: pending, codes: [800, 801, 802, 803],
    });
    if (result.code === 800) throw new Error("二维码已过期，请重新点击登录");
    if (result.code === 802) host.signInPrompt({ qr, text: "已扫码，请在手机上确认登录" });
    if (result.code === 803) {
      if (!pending.cookies.MUSIC_U) throw new Error("网易云未返回有效会话，请重新扫码登录");
      pending.profile = await profileFor(pending);
      if (!pending.profile) throw new Error("无法读取已登录账号，请重新扫码");
      if (startedEpoch !== epoch) break;
      session = pending;
      // Reject requests started against the previous account during QR login.
      resetSessionState();
      profileCheckedAt = Date.now();
      persistSession();
      host.signInPrompt({ text: "登录成功" });
      return pending.profile;
    }
  }
  throw new Error("登录已取消或超时，请重新点击登录");
}

export function signOut() {
  // Forget this plugin's session. Do not affect other NetEase clients.
  clearSession();
}

export async function search({ query, kind = "tracks", offset = 0 }) {
  const types = {
    tracks: [1, "songs", "songCount", toTrack], albums: [10, "albums", "albumCount", toAlbum],
    artists: [100, "artists", "artistCount", toArtist], playlists: [1000, "playlists", "playlistCount", toPlaylist],
    shows: [1009, "djRadios", "djRadiosCount", toShow],
  };
  const type = types[kind];
  if (!type) throw fail("unsupported", "支持歌曲、专辑、歌手、歌单和播客搜索");
  const text = String(query || "").trim();
  if (!text) return { [kind]: [], more: false };
  offset = pageOffset(offset);
  const data = await request("/api/cloudsearch/pc", { s: text, type: type[0], limit: PAGE_SIZE, offset, total: "true" });
  const result = data.result || {};
  const items = result[type[1]] || [];
  const records = kind === "tracks" ? await songDetails(items.map((song) => song.id), items) : items;
  return { [kind]: records.map(type[3]), more: items.length > 0 && offset + items.length < (result[type[2]] || 0) };
}

export async function suggest({ query }) {
  const text = String(query || "").trim();
  if (!text) return [];
  const data = await request("/api/search/suggest/keyword", { s: text }, { keepSession: true });
  const seen = new Set();
  const out = [];
  for (const item of data.result?.allMatch || []) {
    const keyword = String(item?.keyword || "").trim();
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    out.push(keyword);
  }
  return out;
}

export async function recent() {
  const activeSession = currentSession();
  const generation = epoch;
  if (!activeSession.cookies.MUSIC_U) return [];
  const data = await request("/api/play-record/song/list", { limit: 100 }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  const songs = (data.data?.list || []).map(item => item?.data).filter(song => validNumericID(song?.id));
  if (!songs.length) return [];
  const tracks = (await songDetails(songs.map(song => song.id), songs, {
    session: activeSession, keepSession: true,
  })).map(toTrack);
  checkAccountSession(activeSession, generation);
  return tracks;
}

export async function played({ id }) {
  const activeSession = currentSession();
  if (!activeSession.cookies.MUSIC_U) return;
  const identity = trackIdentity(id);
  if (identity.program || !identity.audio) return;
  try {
    await eapi("/api/feedback/weblog", {
      logs: JSON.stringify([{
        action: "play",
        json: {
          type: "song",
          wifi: 0,
          download: 0,
          id: identity.audio,
          time: 0,
          end: "ui",
          source: "list",
          sourceId: "",
        },
      }]),
    }, { session: activeSession, keepSession: true });
  } catch (error) {
    if (error.code === "signIn") throw error;
  }
}

function localClientTime(now = new Date()) {
  const pad = value => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function validNumericID(value) {
  const id = String(value ?? "");
  return /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0 ? id : "";
}

function toHomePlaylist(creative) {
  const resource = creative?.resources?.[0];
  const id = validNumericID(resource?.resourceId ?? creative?.creativeId);
  if (!id) return null;
  const ui = creative?.uiElement || resource?.uiElement || {};
  return toPlaylist({
    id,
    name: ui.mainTitle?.title || resource?.uiElement?.mainTitle?.title || "",
    coverImgUrl: ui.images?.[0]?.imageUrl || ui.image?.imageUrl || resource?.uiElement?.image?.imageUrl || "",
    description: ui.subTitle?.title || "",
  });
}

function toHomeTracks(block) {
  const tracks = [];
  const seen = new Set();
  for (const creative of block?.creatives || []) {
    for (const resource of creative?.resources || []) {
      const song = resource?.resourceExtInfo?.songData;
      const id = validNumericID(song?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      tracks.push(toTrack({ ...song, privilege: resource.resourceExtInfo?.songPrivilege || song.privilege }));
    }
  }
  return tracks;
}

async function discoveryPlaylists(activeSession = currentSession(), limit = 24) {
  const data = await request("/api/personalized/playlist", { limit }, { session: activeSession });
  const raw = data.result || [];
  const playlists = raw.map(toPlaylist);
  // Decorative artwork for navigation, not a preview of private recommendations.
  if (activeSession === session) {
    const entries = raw.map((item, index) => ({
      url: playlists[index].imageUrl,
      title: playlists[index].name,
      description: playlists[index].description,
      tags: item.tags,
    }));
    if (entries.some(entry => entry.url)) mergeDiscoveryArt(entries);
    else if (!discoveryCovers?.length) discoveryCovers = [];
  }
  return playlists;
}

async function dailyRecommendTracks(activeSession, generation) {
  const data = await request("/api/v3/discovery/recommend/songs", {}, { session: activeSession });
  checkAccountSession(activeSession, generation);
  const songs = data.data?.dailySongs || [];
  if (!songs.length) return [];
  const tracks = (await songDetails(songs.map(song => song.id), songs, {
    session: activeSession, keepSession: true, reuseDetails: true,
  })).map(toTrack);
  checkAccountSession(activeSession, generation);
  return tracks;
}

async function personalizedRecommendPlaylists(activeSession, generation) {
  const data = await request("/api/v1/discovery/recommend/resource", {}, { session: activeSession });
  checkAccountSession(activeSession, generation);
  const seen = new Set([PRIVATE_RADAR]);
  const playlists = [];
  const artEntries = [];
  for (const item of data.recommend || []) {
    const id = validNumericID(item?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const mapped = toPlaylist(item);
    playlists.push(mapped);
    artEntries.push({
      url: mapped.imageUrl,
      title: mapped.name,
      description: mapped.description,
      tags: item.tags,
    });
  }
  if (activeSession === session && generation === epoch) {
    mergeDiscoveryArt(artEntries);
  }
  return playlists;
}

const DAILY_REFRESH_HOUR_CST = 6;
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

function parseDayOfMonth(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,2}$/.test(text)) return null;
  const day = Number(text);
  return day >= 1 && day <= 31 ? day : null;
}

function dailyEditionInfo(serverDayOfMonth = null, nowMs = Date.now()) {
  const cstNow = new Date(nowMs + CST_OFFSET_MS);
  const cstYear = cstNow.getUTCFullYear();
  const cstMonth = cstNow.getUTCMonth() + 1;
  const cstDay = cstNow.getUTCDate();
  const cstHour = cstNow.getUTCHours();

  const cstYesterday = new Date(nowMs + CST_OFFSET_MS - 24 * 60 * 60 * 1000);
  const prevDay = cstYesterday.getUTCDate();

  const serverDay = parseDayOfMonth(serverDayOfMonth);
  let isPreviousDay;
  if (serverDay === cstDay) isPreviousDay = false;
  else if (serverDay === prevDay) isPreviousDay = true;
  else isPreviousDay = cstHour < DAILY_REFRESH_HOUR_CST;

  const editionDate = isPreviousDay ? cstYesterday : cstNow;
  const editionMonth = editionDate.getUTCMonth() + 1;
  const editionDay = editionDate.getUTCDate();
  const editionLabel = `${editionMonth}月${editionDay}日`;
  const isoDate = `${editionDate.getUTCFullYear()}-${String(editionMonth).padStart(2, "0")}-${String(editionDay).padStart(2, "0")}`;

  const nextBoundaryUtc = Date.UTC(
    cstYear,
    cstMonth - 1,
    cstHour < DAILY_REFRESH_HOUR_CST ? cstDay : cstDay + 1,
    cstHour < DAILY_REFRESH_HOUR_CST ? DAILY_REFRESH_HOUR_CST : 0, 0, 0, 0,
  ) - CST_OFFSET_MS;
  const msUntilRefresh = Math.max(1000, nextBoundaryUtc - nowMs);

  return {
    isPreviousDay,
    editionLabel,
    isoDate,
    msUntilRefresh,
    heroTitle: isPreviousDay ? "昨日推荐" : "每日推荐",
    pageTitle: isPreviousDay ? `每日推荐 · ${editionLabel}` : "每日推荐",
  };
}

function formatDailySubtitle(edition, rawSubtitle = "") {
  if (edition.isPreviousDay) {
    return `当前仍为昨日（${edition.editionLabel}）推荐 · 每日 6:00 更新`;
  }
  const clean = formatFeaturedSubtitle("每日推荐", rawSubtitle);
  return clean ? `每日 6:00 更新 · ${clean}` : "每日 6:00 更新，根据你的听歌口味精选";
}

function recentDailyServerDay(nowMs = Date.now()) {
  if (!lastDailyServerDay) return null;
  if (nowMs - lastDailyServerDay.at > 60 * 1000) return null;
  if (dailyEditionInfo(null, lastDailyServerDay.at).isoDate !== dailyEditionInfo(null, nowMs).isoDate) {
    return null;
  }
  return lastDailyServerDay.day;
}

function parseTargetQueryParam(targetUrl, key) {
  if (typeof targetUrl !== "string" || !targetUrl) return "";
  try {
    return new URL(targetUrl.replace(/^[a-z][a-z0-9+.-]*:/i, "https:")).searchParams.get(key) || "";
  } catch {
    return "";
  }
}

function formatFeaturedSubtitle(title, rawSubtitle) {
  const cleanTitle = String(title || "").trim();
  let sub = String(rawSubtitle || "").trim();
  if (!sub || sub === cleanTitle) return "";
  if (cleanTitle && sub.startsWith(cleanTitle)) {
    const rest = sub.slice(cleanTitle.length).trimStart();
    if (/^[|｜·]/.test(rest)) sub = rest.slice(1).trim();
  }
  return sub === cleanTitle ? "" : sub;
}

function toFeaturedHomeCard(item) {
  if (!item || typeof item !== "object") return null;
  const cover = usableCoverURL(item.coverUrl);
  const resourceId = validNumericID(item.resourceId);
  if (item.moduleType === "radar" || (item.resourceType === "playList" && resourceId === PRIVATE_RADAR)) {
    const title = String(item.coverText || "私人雷达").trim() || "私人雷达";
    return {
      kind: "radar",
      title,
      subtitle: formatFeaturedSubtitle(title, item.title) || "发现属于你的音乐",
      page: "radar",
      imageUrl: cover,
    };
  }
  if ((item.resourceType === "dailySongs" && item.subResourceType === "style_dailySong") || item.moduleType === "tag_daily_rec") {
    const tagId = validNumericID(item.extData?.tagId) || validNumericID(parseTargetQueryParam(item.targetUrl, "tagId"));
    const categoryId = validNumericID(item.extData?.categoryId) || validNumericID(parseTargetQueryParam(item.targetUrl, "categoryId"));
    if (!tagId) return null;
    const title = String(item.coverText || "").trim() || "分类日推";
    return {
      kind: "style_daily",
      tagId,
      categoryId,
      title,
      subtitle: formatFeaturedSubtitle(title, item.title) || "今日风格推荐",
      page: categoryId ? `daily:tag:${tagId}:${categoryId}` : `daily:tag:${tagId}`,
      imageUrl: cover,
    };
  }
  if (item.resourceType === "playList" || item.resourceType === "toplist" || item.moduleType === "artist_playlist") {
    if (!resourceId || resourceId === PRIVATE_RADAR) return null;
    const title = String(item.coverText || item.title || "").trim();
    if (!title) return null;
    return {
      kind: "playlist",
      playlistId: resourceId,
      title,
      subtitle: formatFeaturedSubtitle(title, item.title) || (item.moduleType === "artist_playlist" ? "专属歌手精选歌单" : ""),
      page: `playlist:${resourceId}`,
      imageUrl: cover,
    };
  }
  return null;
}

async function fetchHomeBatch(activeSession, generation) {
  const form = new URLSearchParams({
    "/api/pc/customize/block/page": JSON.stringify({ newStyle: true }),
    "/api/homepage/block/page": JSON.stringify({
      cursor: JSON.stringify({
        offset: 0,
        blockCodeOrderList: [
          "HOMEPAGE_BLOCK_PLAYLIST_RCMD",
          "HOMEPAGE_BLOCK_STYLE_RCMD",
          "HOMEPAGE_BLOCK_RED_SIMILAR_SONG",
        ],
      }),
      extInfo: JSON.stringify({ abInfo: { "hp-new-homepageV3.1": "t3" } }),
      newStyle: true,
    }),
    "/api/pc/daily/rcmd/block": JSON.stringify({ clientTime: localClientTime() }),
    "/api/pc/recent/listen/list": JSON.stringify({}),
  });
  const batch = await request("/api/batch", {}, {
    session: activeSession,
    form: form.toString(),
    keepSession: true,
    headers: { "x-music-web-os": "web3", "Nm-GCore-Status": "1" },
  });
  checkAccountSession(activeSession, generation);

  const result = {
    radarSection: null,
    styleSection: null,
    similarSection: null,
    fallbackPlaylists: [],
    recentSection: null,
    dailyCards: { featured: [], demotes: [], extraCovers: [] },
  };

  const customize = batch["/api/pc/customize/block/page"];
  if (Number(customize?.code) === 200) {
    const blocks = customize.data?.blocks || [];
    const radar = blocks.find(block => block?.code === "CUSTOMIZE_PLAYLIST_MGC") || blocks[0];
    const playlists = (radar?.creatives || [])
      .map(toHomePlaylist)
      .filter(item => item && item.id !== PRIVATE_RADAR);
    if (playlists.length) {
      result.radarSection = { title: radar.uiElement?.mainTitle?.title || "雷达歌单", playlists };
    }
  }

  const homepage = batch["/api/homepage/block/page"];
  if (Number(homepage?.code) === 200) {
    const blocks = homepage.data?.blocks || [];
    const playlistBlock = blocks.find(block => block?.blockCode === "HOMEPAGE_BLOCK_PLAYLIST_RCMD");
    if (playlistBlock) {
      result.fallbackPlaylists = (playlistBlock.creatives || [])
        .map(toHomePlaylist)
        .filter(item => item && item.id !== PRIVATE_RADAR);
    }
    const styleBlock = blocks.find(block => block?.blockCode === "HOMEPAGE_BLOCK_STYLE_RCMD");
    const styleTracks = toHomeTracks(styleBlock).slice(0, 6);
    if (styleTracks.length) {
      result.styleSection = { title: styleBlock.uiElement?.subTitle?.title || "猜你喜欢的单曲", tracks: styleTracks };
    }
    const similarBlock = blocks.find(block => block?.blockCode === "HOMEPAGE_BLOCK_RED_SIMILAR_SONG");
    const similarTracks = toHomeTracks(similarBlock).slice(0, 6);
    if (similarTracks.length) {
      result.similarSection = { title: similarBlock.uiElement?.subTitle?.title || "根据你喜爱的歌曲推荐", tracks: similarTracks };
    }
  }

  const daily = batch["/api/pc/daily/rcmd/block"];
  if (Number(daily?.code) === 200) {
    const seenPages = new Set();
    const seenTitles = new Set();
    const seenStyleTagIds = new Set();
    const freshTagCategories = new Map();
    const freshTagCovers = new Map();
    const acceptCard = (card, targetList) => {
      if (seenPages.has(card.page) || seenTitles.has(card.title)) return false;
      if (card.kind === "style_daily" && seenStyleTagIds.has(card.tagId)) return false;
      seenPages.add(card.page);
      seenTitles.add(card.title);
      if (card.kind === "style_daily") {
        seenStyleTagIds.add(card.tagId);
        if (card.categoryId) freshTagCategories.set(card.tagId, card.categoryId);
        if (card.imageUrl) freshTagCovers.set(card.tagId, card.imageUrl);
      }
      targetList.push(card);
      return true;
    };
    for (const item of daily.data?.items || []) {
      const cover = usableCoverURL(item?.coverUrl);
      if (item?.moduleType === "daily_song_rec" && !result.dailyCards.daily) {
        const dayOfMonth = parseDayOfMonth(item?.extData?.dayOfMonth) ?? parseDayOfMonth(item?.coverText);
        result.dailyCards.daily = { subtitle: item.title || "", imageUrl: cover, dayOfMonth };
        if (dayOfMonth != null && activeSession === session && generation === epoch) {
          lastDailyServerDay = { day: dayOfMonth, at: Date.now() };
        }
        continue;
      }
      const card = toFeaturedHomeCard(item);
      if (card) {
        if (card.kind === "radar" && !result.dailyCards.radar) {
          result.dailyCards.radar = card;
        }
        acceptCard(card, result.dailyCards.featured);
      }
      if (cover && ["user_like", "fm", "song_fm", "artist_fm", "artist_playlist"].includes(item?.moduleType)) {
        result.dailyCards.extraCovers.push(cover);
      }
    }
    for (const item of daily.data?.extInfo?.pcRcmdDemoteItems || []) {
      if (item?.resourceType !== "dailySongs" || item?.subResourceType !== "style_dailySong") continue;
      const card = toFeaturedHomeCard(item);
      if (!card) continue;
      acceptCard(card, result.dailyCards.demotes);
    }
    if (activeSession === session && generation === epoch) {
      for (const [tagId, catId] of freshTagCategories) dailyCategoryByTag.set(tagId, catId);
      if (freshTagCovers.size) {
        dailyTagOfficialCovers.clear();
        for (const [tagId, cover] of freshTagCovers) dailyTagOfficialCovers.set(tagId, cover);
      }
    }
  }

  const recent = batch["/api/pc/recent/listen/list"];
  if (Number(recent?.code) === 200) {
    const seenPlaylists = new Set();
    const seenAlbums = new Set();
    const playlists = [];
    const albums = [];
    for (const item of recent.data?.resources || []) {
      const id = validNumericID(item?.resourceId);
      if (!id) continue;
      if (["list", "playlist", "toplist"].includes(item.resourceType)) {
        if (seenPlaylists.has(id)) continue;
        seenPlaylists.add(id);
        playlists.push(toPlaylist({
          id, name: item.title || "", coverImgUrl: item.coverUrlList?.[0] || "", description: item.tag || "",
        }));
      } else if (item.resourceType === "album") {
        if (seenAlbums.has(id)) continue;
        seenAlbums.add(id);
        albums.push(toAlbum({
          id, name: item.title || "", picUrl: item.coverUrlList?.[0] || "",
        }));
      }
    }
    if (playlists.length) {
      result.recentSection = { title: recent.data?.title || "最近常听", playlists };
    }
    if (albums.length) {
      result.recentAlbumSection = { title: "最近常听的专辑", albums };
    }
  }

  return result;
}

const SQUARE_FEATURED_LIMIT = 18;
const OFFICIAL_CHART_NAMES = new Set(["飙升榜", "新歌榜", "原创榜", "热歌榜"]);
const SPONSORED_CHART_PATTERN = /(车友爱听榜|荣耀音乐|小天才|喜力|蛋仔派对|LOOK直播|星云榜|音乐合伙人|黑胶VIP)/i;
const GLOBAL_CHART_PATTERN = /(UK|Billboard|Beatport|Oricon|NRJ|俄罗斯|全球|欧美|韩语|日语|俄语|越南语|泰语)/i;

const CATEGORY_COVER_HINTS = [
  [/嘻哈|说唱|hip[\s-]?hop|rap/i, ["嘻哈", "说唱", "rap", "hip-hop", "hiphop", "trap", "freestyle", "beat", "boom bap"]],
  [/电音|电子|edm|electro|synth|house|techno|trance/i, ["电音", "电子", "edm", "synth", "synthwave", "house", "techno", "trance", "future bass", "dubstep", "电波"]],
  [/dj|慢摇|remix|蹦迪/i, ["dj", "慢摇", "remix", "蹦迪", "串烧", "车载", "夜店", "club", "disco", "电音"]],
  [/民谣|folk/i, ["民谣", "folk", "吉他", "木吉他", "校园", "城市民谣", "故事", "晚风", "诗人", "独立"]],
  [/华语流行|华语/i, ["华语", "国语", "中文", "流行", "华语流行", "金曲", "单曲循环", "热歌", "ktv"]],
  [/轻音乐|纯音乐|器乐|instrumental|piano|ambient/i, ["轻音乐", "纯音乐", "钢琴", "器乐", "治愈", "放松", "安静", "助眠", "白噪音", "环境音乐", "ambient", "piano", "new age"]],
  [/国风|古风|中国风|民族/i, ["国风", "古风", "中国风", "戏腔", "汉服", "江湖", "琵琶", "古筝", "二胡", "笛子", "民族", "仙侠"]],
  [/欧美流行|欧美|英语|pop/i, ["欧美", "英文", "英语", "billboard", "pop", "热歌", "电台", "流行"]],
  [/r&b|节奏布鲁斯|soul|灵魂/i, ["r&b", "soul", "灵魂", "布鲁斯", "蓝调", "微醺", "丝滑", "节奏", "urban", "neo soul"]],
  [/二次元|acg|动漫|anime|vocaloid|初音|galgame/i, ["二次元", "acg", "动漫", "anime", "日系", "日语", "vocaloid", "初音", "番剧", "ost", "宅", "燃", "galgame"]],
  [/韩系|韩语|k[\s-]?pop/i, ["韩系", "韩语", "kpop", "k-pop", "韩国", "韩流", "爱豆", "男团", "女团"]],
  [/日系|日语|j[\s-]?pop|city\s*pop/i, ["日系", "日语", "jpop", "j-pop", "日本", "city pop", "citypop", "涩谷", "tokyo", "anime", "acg"]],
  [/摇滚|rock|朋克|punk/i, ["摇滚", "rock", "朋克", "punk", "乐队", "band", "live", "吉他", "后摇", "post-rock", "英伦", "indie"]],
  [/金属|metal|重金属/i, ["金属", "metal", "重金属", "核", "core", "硬核", "dark", "摇滚", "rock"]],
  [/爵士|jazz/i, ["爵士", "jazz", "萨克斯", "bossa", "小酒馆", "微醺", "咖啡", "深夜", "复古", "摇摆", "swing"]],
  [/古典|交响|classical/i, ["古典", "交响", "classical", "钢琴", "小提琴", "大提琴", "奏鸣曲", "巴洛克", "肖邦", "贝多芬", "莫扎特", "音乐厅"]],
  [/雷鬼|reggae|ska/i, ["雷鬼", "reggae", "ska", "海岛", "夏日", "阳光", "拉丁", "律动"]],
  [/蓝调|布鲁斯|blues/i, ["蓝调", "布鲁斯", "blues", "吉他", "爵士", "jazz", "灵魂", "微醺", "深夜"]],
  [/乡村|country/i, ["乡村", "country", "公路", "吉他", "民谣", "folk", "西部", "田园", "原声"]],
  [/新世纪|new\s*age/i, ["新世纪", "new age", "空灵", "纯音乐", "轻音乐", "冥想", "治愈", "自然", "森林", "ambient"]],
  [/独立|indie/i, ["独立", "indie", "乐队", "小众", "另类", "民谣", "后摇", "梦幻", "dream pop", "shoegaze"]],
  [/粤语|cantopop|港乐/i, ["粤语", "港乐", "香港", "cantopop", "经典", "怀旧", "金曲", "ktv"]],
  [/伤感|emo|失恋|难过/i, ["伤感", "emo", "失恋", "眼泪", "遗憾", "心碎", "深夜", "孤独", "治愈", "抒情"]],
  [/放松|休闲|chill|惬意/i, ["放松", "chill", "惬意", "解压", "周末", "慵懒", "轻松", "微风", "午后", "咖啡"]],
  [/抒情|温暖|温柔|ballad/i, ["抒情", "温柔", "温暖", "情歌", "慢歌", "晚安", "叙事", "ballad", "声线"]],
  [/欢快|快乐|开心|元气|阳光/i, ["欢快", "快乐", "开心", "元气", "阳光", "夏日", "轻快", "好心情", "活力", "甜"]],
  [/浪漫|甜蜜|恋爱|心动|告白/i, ["浪漫", "甜蜜", "恋爱", "心动", "告白", "约会", "温柔", "情歌", "晚风"]],
  [/兴奋|燃|激情|热血/i, ["燃", "热血", "兴奋", "高燃", "激情", "躁", "运动", "健身", "派对", "电音"]],
  [/思念|怀旧|回忆|青春/i, ["思念", "怀旧", "回忆", "青春", "老歌", "经典", "曾经", "校园", "往事"]],
  [/治愈|安慰|温暖/i, ["治愈", "安慰", "温暖", "温柔", "安静", "晚风", "希望", "星光", "轻音乐"]],
  [/学习|专注|工作|阅读|自习/i, ["学习", "专注", "工作", "阅读", "自习", "刷题", "写作业", "纯音乐", "轻音乐", "lofi", "lo-fi", "钢琴"]],
  [/助眠|睡眠|入睡|晚安|睡前/i, ["助眠", "睡眠", "入睡", "晚安", "睡前", "催眠", "雨声", "白噪音", "安静", "轻音乐", "纯音乐"]],
  [/运动|健身|跑步|训练|骑行/i, ["运动", "健身", "跑步", "训练", "骑行", "燃脂", "高燃", "bpm", "节奏", "电音"]],
  [/ktv|麦霸|合唱|必点/i, ["ktv", "麦霸", "合唱", "必点", "金曲", "华语", "流行", "怀旧"]],
  [/咖啡厅|咖啡|下午茶|书店/i, ["咖啡", "下午茶", "书店", "慵懒", "爵士", "jazz", "bossa", "轻音乐", "午后", "chill"]],
  [/夜店|派对|酒吧|蹦迪|disco/i, ["夜店", "派对", "酒吧", "party", "club", "dj", "电音", "蹦迪", "disco", "律动"]],
  [/微醺|小酒馆|氛围|夜晚|深夜/i, ["微醺", "酒馆", "氛围", "深夜", "夜晚", "r&b", "jazz", "爵士", "city pop", "lofi"]],
  [/偶像|idol|应援|女团|男团/i, ["偶像", "idol", "应援", "女团", "男团", "kpop", "韩系", "日系", "甜"]],
  [/草原|蒙古|马头琴|西北/i, ["草原", "蒙古", "马头琴", "民歌", "民族", "辽阔", "大草原", "西北", "游牧"]],
  [/车载|开车|驾驶|自驾|公路/i, ["车载", "开车", "驾驶", "自驾", "公路", "兜风", "旅途", "旅行"]],
  [/旅行|旅途|出游|散步/i, ["旅行", "旅途", "出游", "散步", "兜风", "公路", "晚风", "自由", "远方"]],
  [/清晨|早安|晨跑|早晨/i, ["清晨", "早安", "晨跑", "早晨", "阳光", "起床", "元气"]],
  [/雨天|下雨|阴天/i, ["雨天", "下雨", "雨声", "阴天", "安静", "窗外", "微凉"]],
];

const NICHE_MISMATCH_PATTERNS = {
  calm: /合成器|synthwave|说唱|\brap\b|嘻哈|hip[\s-]?hop|金属|\bmetal\b|重金属|硬核|蹦迪|夜店|\bdj\b|慢摇|电音|\bedm\b|\bclub\b/i,
  intense: /助眠|催眠|白噪音|摇篮曲|宝宝|纯音乐|冥想|古典|交响/i,
};
const CALM_TAG_PATTERN = /民谣|古典|轻音乐|纯音乐|新世纪|助眠|睡眠|学习|专注|治愈|咖啡厅|茶|书店|国风|古风|雨天/;
const INTENSE_TAG_PATTERN = /电音|dj|慢摇|摇滚|金属|嘻哈|说唱|夜店|运动|健身|兴奋|燃/i;

function categoryKeywordsFor(tagName) {
  const source = String(tagName || "");
  const keywords = new Set();
  if (source) keywords.add(source.toLowerCase());
  for (const [pattern, words] of CATEGORY_COVER_HINTS) {
    if (pattern.test(source)) {
      for (const word of words) keywords.add(word.toLowerCase());
    }
  }
  return [...keywords];
}

function scoreArtForCategory(entry, tagName, keywords) {
  const titleText = entry.title.toLowerCase();
  const descText = entry.description.toLowerCase();
  const tagsText = entry.tags.join(" ").toLowerCase();
  const exactTag = String(tagName || "").toLowerCase();
  let score = 0;
  if (exactTag) {
    if (entry.tags.some(t => t.toLowerCase() === exactTag)) score += 10;
    if (titleText.includes(exactTag)) score += 8;
    if (descText.includes(exactTag)) score += 4;
  }
  for (const kw of keywords) {
    if (!kw || kw === exactTag) continue;
    if (entry.tags.some(t => t.toLowerCase().includes(kw))) score += 5;
    if (titleText.includes(kw)) score += 4;
    if (descText.includes(kw)) score += 2;
  }
  const combined = `${titleText} ${descText} ${tagsText}`;
  if (CALM_TAG_PATTERN.test(tagName) && NICHE_MISMATCH_PATTERNS.calm.test(combined)) score -= 6;
  if (INTENSE_TAG_PATTERN.test(tagName) && NICHE_MISMATCH_PATTERNS.intense.test(combined)) score -= 6;
  return score;
}

function artEntry(entry) {
  if (typeof entry === "string") {
    const url = usableCoverURL(entry);
    return url ? { url, title: "", description: "", tags: [] } : null;
  }
  const url = usableCoverURL(entry?.url || entry?.imageUrl || entry?.coverImgUrl || entry?.picUrl);
  if (!url) return null;
  return {
    url,
    title: String(entry.title || entry.name || ""),
    description: String(entry.description || entry.copywriter || ""),
    tags: Array.isArray(entry.tags) ? entry.tags.map(tag => String(tag || "")).filter(Boolean) : [],
  };
}

const DISCOVERY_ART_MAX = 200;

function mergeDiscoveryArt(entries = []) {
  const byURL = new Map((discoveryArt || []).map(item => [item.url, item]));
  for (const raw of entries) {
    const entry = artEntry(raw);
    if (!entry) continue;
    const prev = byURL.get(entry.url);
    if (!prev) {
      byURL.set(entry.url, entry);
    } else {
      const mergedTags = entry.tags.length || prev.tags.length
        ? [...new Set([...prev.tags, ...entry.tags])]
        : [];
      byURL.set(entry.url, {
        url: entry.url,
        title: prev.title || entry.title,
        description: prev.description || entry.description,
        tags: mergedTags,
      });
    }
  }
  if (byURL.size) {
    const all = [...byURL.values()];
    discoveryArt = all.length > DISCOVERY_ART_MAX ? all.slice(-DISCOVERY_ART_MAX) : all;
    discoveryCovers = discoveryArt.map(item => item.url);
  }
  return discoveryArt || [];
}

function mergeDiscoveryCovers(urls = []) {
  mergeDiscoveryArt(urls);
  return discoveryCovers || [];
}

async function loadCoverPool(minCount, activeSession, generation) {
  const requestLimit = Math.max(40, minCount);
  let hadError = false;
  if (activeSession.cookies.MUSIC_U) {
    try {
      const list = await personalizedRecommendPlaylists(activeSession, generation);
      if (activeSession === session && generation === epoch) mergeDiscoveryArt(list);
    } catch (error) {
      if (error.code === "signIn") throw error;
      hadError = true;
    }
    if ((discoveryArt?.length || 0) >= minCount && discoveryCovers?.length) return true;
  }
  try {
    const data = await request("/api/personalized/playlist", { limit: requestLimit }, {
      session: activeSession, keepSession: true,
    });
    if (activeSession === session && generation === epoch) {
      const raw = data.result || [];
      const mapped = raw.map(toPlaylist);
      mergeDiscoveryArt(raw.map((item, index) => ({
        url: mapped[index].imageUrl,
        title: mapped[index].name,
        description: mapped[index].description,
        tags: item.tags,
      })));
      if (!hadError && discoveryCovers === null) discoveryCovers = [];
    }
  } catch (error) {
    if (error.code === "signIn") throw error;
  }
  return Boolean(discoveryCovers?.length);
}

async function ensureCoverPool(minCount, activeSession = currentSession(), generation = epoch) {
  if ((discoveryArt?.length || 0) >= minCount && discoveryCovers?.length) return true;
  if (pendingCoverPool && pendingCoverPool.session === activeSession &&
      pendingCoverPool.generation === generation && pendingCoverPool.minCount >= minCount) {
    return pendingCoverPool.promise;
  }
  const entry = {
    session: activeSession,
    generation,
    minCount,
    promise: loadCoverPool(minCount, activeSession, generation),
  };
  pendingCoverPool = entry;
  try {
    return await entry.promise;
  } finally {
    if (pendingCoverPool === entry) pendingCoverPool = null;
  }
}

function discoveryCover(index) {
  return discoveryCovers?.length ? discoveryCovers[index % discoveryCovers.length] : "";
}

async function discoverySection(activeSession = currentSession(), limit = 24) {
  try {
    return { title: "推荐歌单", playlists: await discoveryPlaylists(activeSession, limit) };
  } catch (error) {
    // Authentication failures still reach the host's sign-in flow. Optional
    // recommendations and cover art must not hide the navigation or radio.
    if (error.code === "signIn") throw error;
    return {
      title: "推荐歌单", empty: "推荐歌单暂时无法加载，点击「查看全部」重试；其他入口仍可使用。",
      morePage: "discovery",
    };
  }
}

export async function home() {
  const ttl = Math.min(60 * 1000, dailyEditionInfo().msUntilRefresh);
  return cachedPage("home", ttl, loadHome);
}

async function loadHome() {
  const activeSession = currentSession();
  const generation = epoch;
  if (!activeSession.cookies.MUSIC_U) {
    const recommendations = await discoverySection(activeSession, 36);
    const guestPlaylists = recommendations.playlists || [];
    const shownCount = guestPlaylists.length >= 30
      ? 24
      : guestPlaylists.length >= 24
        ? 18
        : guestPlaylists.length >= 18
          ? 12
          : guestPlaylists.length > 6
            ? guestPlaylists.length - 6
            : guestPlaylists.length;
    const displayedGuestPlaylists = guestPlaylists.slice(0, shownCount);
    const frontCovers = new Set(displayedGuestPlaylists.map(item => usableCoverURL(item.imageUrl)).filter(Boolean));
    const guestLinkPool = [
      ...guestPlaylists.slice(shownCount).map(item => usableCoverURL(item.imageUrl)).filter(url => url && !frontCovers.has(url)),
      ...(discoveryCovers || []).map(usableCoverURL).filter(url => url && !frontCovers.has(url)),
    ].filter(Boolean);
    const usedGuestCovers = new Set();
    let guestFallback = 0;
    const pickGuestCover = () => {
      for (const candidate of guestLinkPool) {
        if (!usedGuestCovers.has(candidate)) {
          usedGuestCovers.add(candidate);
          return candidate;
        }
      }
      return usableCoverURL(discoveryCover(guestFallback++));
    };
    const publicRecommendations = recommendations.playlists
      ? { ...recommendations, playlists: displayedGuestPlaylists, morePage: "discovery" }
      : recommendations;
    return {
      title: "发现音乐", subtitle: "网易云音乐 · 发现喜欢的音乐",
      sections: [
        publicRecommendations,
        { title: "探索音乐", links: [
          { title: "精选歌单", subtitle: "按分类发现官方精选歌单", page: "square", imageUrl: pickGuestCover() },
          { title: "排行榜", subtitle: "官方榜单与新歌热榜", page: "charts", imageUrl: pickGuestCover() },
        ] },
        { title: "登录后可用", links: [
          { title: "每日推荐", subtitle: "登录后每天更新，为你推荐好音乐", page: "daily", imageUrl: pickGuestCover() },
          { title: "私人雷达", subtitle: "登录后发现属于你的音乐", page: "radar", imageUrl: pickGuestCover() },
          { title: "听歌排行", subtitle: "登录后查看最近一周常听", page: "record:week", imageUrl: pickGuestCover() },
          { title: "音乐云盘", subtitle: "登录后播放我的云盘歌曲", page: "cloud:0", imageUrl: pickGuestCover() },
        ] },
      ],
    };
  }

  const [dailyResult, recommendResult, batchResult] = await Promise.allSettled([
    dailyRecommendTracks(activeSession, generation),
    personalizedRecommendPlaylists(activeSession, generation),
    fetchHomeBatch(activeSession, generation),
  ]);
  for (const outcome of [dailyResult, recommendResult, batchResult]) {
    if (outcome.status === "rejected" && outcome.reason?.code === "signIn") throw outcome.reason;
  }
  checkAccountSession(activeSession, generation);

  const dailyTracks = dailyResult.status === "fulfilled" ? dailyResult.value : [];
  const batch = batchResult.status === "fulfilled" ? batchResult.value : null;
  const personalized = recommendResult.status === "fulfilled" && recommendResult.value.length
    ? recommendResult.value
    : (batch?.fallbackPlaylists?.length ? batch.fallbackPlaylists : []);

  const dailyCard = batch?.dailyCards?.daily;
  const dailyEdition = dailyEditionInfo(dailyCard?.dayOfMonth ?? null);
  const dailySubtitle = formatDailySubtitle(dailyEdition, dailyCard?.subtitle);
  const radarCard = batch?.dailyCards?.radar;
  const rawFeatured = batch?.dailyCards?.featured || [];
  const rawDemotes = batch?.dailyCards?.demotes || [];
  const heroCover = usableCoverURL(dailyTracks[0]?.album?.imageUrl);

  // Align the second row with NetEase Webplayer's official "精选推荐" cards
  // (Private Radar, artist pick, style daily mixes, mood & trend playlists),
  // using their genuine official covers without extra network requests.
  const targetFeatured = 6;
  const officialCards = [];
  const officialPages = new Set();
  const officialCovers = new Set(heroCover ? [heroCover] : []);
  const pushOfficialCard = (card, skipDuplicateCover = false) => {
    if (!card || officialCards.length >= targetFeatured) return;
    if (officialPages.has(card.page)) return;
    if (skipDuplicateCover && card.imageUrl && officialCovers.has(card.imageUrl)) return;
    officialPages.add(card.page);
    if (card.imageUrl) officialCovers.add(card.imageUrl);
    officialCards.push({
      title: card.title,
      subtitle: card.subtitle || "",
      page: card.page,
      imageUrl: card.imageUrl || "",
      playlistId: card.playlistId || "",
    });
  };
  if (!dailyTracks.length) {
    pushOfficialCard({
      title: dailyEdition.heroTitle,
      subtitle: dailySubtitle,
      page: "daily",
      imageUrl: dailyCard?.imageUrl || "",
    });
  }
  pushOfficialCard(radarCard || {
    title: "私人雷达",
    subtitle: "发现属于你的音乐",
    page: "radar",
    imageUrl: "",
  });
  for (const card of rawFeatured) pushOfficialCard(card, false);

  const featuredPlaylistIds = new Set(officialCards.map(card => card.playlistId).filter(Boolean));
  const dedupedPersonalized = personalized.filter(item => !featuredPlaylistIds.has(item.id));
  const homePersonalized = dedupedPersonalized.length ? dedupedPersonalized : personalized;

  let recommendations;
  if (homePersonalized.length) {
    mergeDiscoveryArt([
      ...rawFeatured.map(card => ({ url: card.imageUrl, title: card.title, description: card.subtitle })),
      ...rawDemotes.map(card => ({ url: card.imageUrl, title: card.title, description: card.subtitle })),
      ...personalized.map(item => ({ url: item.imageUrl, title: item.name, description: item.description })),
      ...(batch?.radarSection?.playlists || []).map(item => ({ url: item.imageUrl, title: item.name, description: item.description })),
      ...dailyTracks.map(track => ({
        url: track.album?.imageUrl,
        title: [track.name, track.album?.name, ...(track.artists || []).map(a => a.name)].filter(Boolean).join(" "),
      })),
      ...(batch?.styleSection?.tracks || []).map(track => ({
        url: track.album?.imageUrl,
        title: [track.name, track.album?.name, ...(track.artists || []).map(a => a.name)].filter(Boolean).join(" "),
      })),
      ...(batch?.similarSection?.tracks || []).map(track => ({
        url: track.album?.imageUrl,
        title: [track.name, track.album?.name, ...(track.artists || []).map(a => a.name)].filter(Boolean).join(" "),
      })),
    ]);
    recommendations = {
      title: "推荐歌单",
      playlists: homePersonalized.slice(0, 12),
      morePage: "recommendations",
    };
  } else {
    recommendations = await discoverySection(activeSession);
    checkAccountSession(activeSession, generation);
  }

  const shownRecommended = recommendations.playlists || [];
  for (const item of shownRecommended) {
    const cover = usableCoverURL(item.imageUrl);
    if (cover) officialCovers.add(cover);
  }
  for (const card of rawDemotes) pushOfficialCard(card, true);

  const usedLinkCovers = new Set([
    ...officialCovers,
    dailyCard?.imageUrl,
    radarCard?.imageUrl,
  ].filter(Boolean));
  const linkCoverPool = [
    ...homePersonalized.slice(12).map(item => item.imageUrl),
    ...(batch?.dailyCards?.extraCovers || []),
    ...rawDemotes.map(card => card.imageUrl),
    ...dailyTracks.slice(3).map(t => t.album?.imageUrl),
    ...(batch?.styleSection?.tracks || []).map(t => t.album?.imageUrl),
    ...(batch?.similarSection?.tracks || []).map(t => t.album?.imageUrl),
    ...(batch?.radarSection?.playlists || []).map(p => p.imageUrl),
    ...(discoveryCovers || []),
  ].map(usableCoverURL).filter(Boolean);
  let linkCoverFallback = 0;
  const pickLinkCover = () => {
    for (const candidate of linkCoverPool) {
      if (!usedLinkCovers.has(candidate)) {
        usedLinkCovers.add(candidate);
        return candidate;
      }
    }
    return usableCoverURL(discoveryCover(linkCoverFallback++));
  };

  const featuredLinks = officialCards.map(card => ({
    title: card.title,
    subtitle: card.subtitle,
    page: card.page,
    imageUrl: card.imageUrl || pickLinkCover(),
  }));
  const fallbackLinks = [
    { title: "分类日推", subtitle: "按风格和场景听", page: "daily:categories" },
    { title: "本周排行", subtitle: "最近一周常听", page: "record:week" },
    { title: "总排行", subtitle: "所有时间听歌排行", page: "record:all" },
    { title: "音乐云盘", subtitle: "我的云盘歌曲", page: "cloud:0" },
    { title: "排行榜", subtitle: "网易云官方榜单", page: "charts" },
  ];
  for (const fallback of fallbackLinks) {
    if (featuredLinks.length >= targetFeatured) break;
    if (officialPages.has(fallback.page)) continue;
    officialPages.add(fallback.page);
    featuredLinks.push({ ...fallback, imageUrl: pickLinkCover() });
  }

  const sections = [];
  if (dailyTracks.length) {
    sections.push({
      title: dailyEdition.heroTitle,
      pageTitle: dailyEdition.pageTitle,
      subtitle: dailySubtitle,
      tracks: dailyTracks,
    });
  }
  sections.push(
    { title: "精选推荐", links: featuredLinks, morePage: "daily:categories" },
    recommendations,
  );
  const shownPlaylistIds = new Set([
    PRIVATE_RADAR,
    ...featuredPlaylistIds,
    ...(recommendations.playlists || []).map(item => item.id),
  ]);
  if (batch?.radarSection) {
    const dedupedRadar = batch.radarSection.playlists.filter(item => !shownPlaylistIds.has(item.id));
    if (dedupedRadar.length) {
      sections.push({ ...batch.radarSection, playlists: dedupedRadar });
    }
  }
  if (batch?.recentSection) sections.push(batch.recentSection);
  if (batch?.recentAlbumSection) sections.push(batch.recentAlbumSection);
  if (batch?.styleSection) sections.push(batch.styleSection);
  if (batch?.similarSection) sections.push(batch.similarSection);
  return {
    title: "发现音乐", subtitle: "网易云音乐 · 为你定制的发现页",
    sections,
  };
}

async function followedArtists(limit = 2000) {
  const activeSession = currentSession();
  const generation = epoch;
  await requireAccount();
  checkAccountSession(activeSession, generation);
  const result = new Map();
  for (let offset = 0; offset < limit;) {
    const pageLimit = Math.min(100, limit - offset);
    const data = await request("/api/artist/sublist", { limit: pageLimit, offset, total: "true" }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    const items = data.data || [];
    const previousSize = result.size;
    for (const item of items) {
      const id = validNumericID(item?.id);
      if (id) result.set(id, { ...toArtist(item), following: true });
    }
    if (!data.hasMore || !items.length || result.size === previousSize) break;
    offset += items.length;
  }
  return [...result.values()];
}

export async function browse({ page }) {
  let ttl = 0;
  if (page === "square" || page === "charts" || page.startsWith("square:tag:")) ttl = 5 * 60 * 1000;
  else if (page === "daily:categories") ttl = 10 * 60 * 1000;
  else if (page === "recommendations" || page === "discovery") ttl = 60 * 1000;
  return ttl ? cachedPage(`browse:${page}`, ttl, () => loadBrowse({ page })) : loadBrowse({ page });
}

async function loadBrowse({ page }) {
  if (page === "me") {
    const activeSession = currentSession();
    const generation = epoch;
    const profile = await requireAccount();
    checkAccountSession(activeSession, generation);
    const [artistsRes, albumsRes, playlistsRes, recentRes] = await Promise.allSettled([
      followedArtists(12),
      savedAlbums({ offset: 0 }),
      playlists(),
      recent(),
    ]);
    for (const outcome of [artistsRes, albumsRes, playlistsRes, recentRes]) {
      if (outcome.status === "rejected" && outcome.reason?.code === "signIn") throw outcome.reason;
    }
    checkAccountSession(activeSession, generation);
    const lowerCovers = new Set([
      ...(albumsRes.status === "fulfilled" ? albumsRes.value.albums.slice(0, 12).map(item => item.imageUrl) : []),
      ...(playlistsRes.status === "fulfilled" ? playlistsRes.value.slice(0, 12).map(item => item.imageUrl) : []),
    ].filter(Boolean));
    const recentCovers = recentRes.status === "fulfilled"
      ? recentRes.value.map(item => usableCoverURL(item.album?.imageUrl)).filter(Boolean)
      : [];
    const preferredCovers = [...new Set([
      ...recentCovers.filter(url => !lowerCovers.has(url)),
      ...(discoveryCovers || []).map(usableCoverURL).filter(url => url && !lowerCovers.has(url)),
      ...(albumsRes.status === "fulfilled" ? albumsRes.value.albums.slice(12).map(item => usableCoverURL(item.imageUrl)) : []),
      ...(playlistsRes.status === "fulfilled" ? playlistsRes.value.slice(12).map(item => usableCoverURL(item.imageUrl)) : []),
      ...(usableCoverURL(profile.imageUrl) && !lowerCovers.has(usableCoverURL(profile.imageUrl)) ? [usableCoverURL(profile.imageUrl)] : []),
    ].filter(Boolean))];
    const fallbackCovers = [...new Set([
      ...preferredCovers,
      ...recentCovers,
      ...(albumsRes.status === "fulfilled" ? albumsRes.value.albums.map(item => usableCoverURL(item.imageUrl)) : []),
      ...(playlistsRes.status === "fulfilled" ? playlistsRes.value.map(item => usableCoverURL(item.imageUrl)) : []),
      ...(discoveryCovers || []).map(usableCoverURL),
      usableCoverURL(profile.imageUrl),
    ].filter(Boolean))];
    const usedMeCovers = new Set();
    let fallbackIndex = 0;
    const pickMeCover = () => {
      for (const candidate of preferredCovers) {
        if (!usedMeCovers.has(candidate)) {
          usedMeCovers.add(candidate);
          return candidate;
        }
      }
      if (!fallbackCovers.length) return "";
      for (const candidate of fallbackCovers) {
        if (!usedMeCovers.has(candidate)) {
          usedMeCovers.add(candidate);
          return candidate;
        }
      }
      return fallbackCovers[fallbackIndex++ % fallbackCovers.length];
    };
    const sections = [
      { title: "常用入口", links: [
        { title: "最近播放", subtitle: "最近听过的歌曲", page: "recent", imageUrl: pickMeCover() },
        { title: "私人雷达", subtitle: "发现属于你的音乐", page: "radar", imageUrl: pickMeCover() },
        { title: "最近一周", subtitle: "听歌排行", page: "record:week", imageUrl: pickMeCover() },
        { title: "所有时间", subtitle: "听歌排行", page: "record:all", imageUrl: pickMeCover() },
        { title: "音乐云盘", subtitle: "我的云盘歌曲", page: "cloud:0", imageUrl: pickMeCover() },
        { title: "分类日推", subtitle: "按风格和场景听", page: "daily:categories", imageUrl: pickMeCover() },
      ] },
    ];
    if (artistsRes.status === "fulfilled" && artistsRes.value.length) {
      sections.push({ title: "关注的歌手", artists: artistsRes.value, morePage: "followed:artists" });
    }
    if (albumsRes.status === "fulfilled" && albumsRes.value.albums.length) {
      sections.push({ title: "收藏的专辑", albums: albumsRes.value.albums.slice(0, 12) });
    }
    if (playlistsRes.status === "fulfilled" && playlistsRes.value.length) {
      const created = playlistsRes.value.filter(item => item.mine);
      const saved = playlistsRes.value.filter(item => !item.mine);
      if (created.length) sections.push({ title: "创建的歌单", playlists: created });
      if (saved.length) sections.push({ title: "收藏的歌单", playlists: saved });
    }
    return {
      title: profile.name || "我的主页",
      subtitle: "网易云音乐 · 我的主页",
      imageUrl: profile.imageUrl || "",
      sections,
    };
  }
  if (page === "square") {
    const [tagsRes, listRes] = await Promise.all([
      request("/api/playlist/highquality/tags", {}, { keepSession: true }),
      request("/api/playlist/highquality/list", { cat: "全部", limit: SQUARE_FEATURED_LIMIT + 36 }, { keepSession: true }),
    ]);
    const seenIds = new Set();
    const rawPlaylists = [];
    for (const item of listRes.playlists || []) {
      const id = validNumericID(item?.id);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      rawPlaylists.push(item);
    }
    const featuredRaw = rawPlaylists.slice(0, SQUARE_FEATURED_LIMIT);
    const spareRaw = rawPlaylists.slice(SQUARE_FEATURED_LIMIT);
    const playlists = featuredRaw.map(toPlaylist);
    mergeDiscoveryArt(rawPlaylists.map(item => {
      const mapped = toPlaylist(item);
      return { url: mapped.imageUrl, title: mapped.name, description: mapped.description, tags: item.tags };
    }));
    const shownCovers = new Set(playlists.map(item => item.imageUrl).filter(Boolean));
    const spareEntries = spareRaw.map(item => ({
      tags: Array.isArray(item.tags) ? item.tags : [],
      imageUrl: usableCoverURL(toPlaylist(item).imageUrl),
    })).filter(entry => entry.imageUrl);
    const usedTagCovers = new Set(shownCovers);
    const sparePool = [
      ...spareEntries.map(entry => entry.imageUrl),
      ...(discoveryCovers || []).map(usableCoverURL),
    ].filter(Boolean);
    const fallbackCovers = playlists.map(item => usableCoverURL(item.imageUrl)).filter(Boolean);
    let fallbackIndex = 0;
    const pickTagCover = (tagName) => {
      const tagged = spareEntries.find(entry => entry.tags.includes(tagName) && !usedTagCovers.has(entry.imageUrl));
      if (tagged) {
        usedTagCovers.add(tagged.imageUrl);
        return tagged.imageUrl;
      }
      for (const candidate of sparePool) {
        if (!usedTagCovers.has(candidate)) {
          usedTagCovers.add(candidate);
          return candidate;
        }
      }
      return fallbackCovers.length
        ? fallbackCovers[fallbackIndex++ % fallbackCovers.length]
        : discoveryCover(fallbackIndex++);
    };
    const seenTags = new Set();
    const links = (tagsRes.tags || [])
      .filter(tag => {
        if (!tag?.name || seenTags.has(tag.name)) return false;
        seenTags.add(tag.name);
        return true;
      })
      .map(tag => ({
        title: tag.name,
        subtitle: "精品歌单",
        page: `square:tag:${encodeURIComponent(tag.name)}:0`,
        imageUrl: pickTagCover(tag.name),
      }));
    const hasMore = rawPlaylists.length > SQUARE_FEATURED_LIMIT || Boolean(listRes.more);
    const nextCursor = Number(featuredRaw.at(-1)?.updateTime || listRes.lasttime || 0);
    const sections = [{
      title: "全部精品歌单",
      playlists,
      empty: "暂时没有精选歌单",
      morePage: hasMore && playlists.length > 0 && Number.isSafeInteger(nextCursor) && nextCursor > 0
        ? `square:tag:${encodeURIComponent("全部")}:${nextCursor}`
        : "",
    }];
    if (links.length) sections.push({ title: "分类精选", links });
    return { title: "精选歌单", subtitle: "网易云音乐 · 精品歌单广场", sections };
  }
  if (page.startsWith("square:tag:")) {
    const rest = page.slice(11);
    const split = rest.lastIndexOf(":");
    const rawCat = split >= 0 ? rest.slice(0, split) : rest;
    const rawCursor = split >= 0 ? rest.slice(split + 1) : "0";
    if (rawCursor && !/^\d+$/.test(rawCursor)) throw fail("unsupported", "无效的歌单分页游标");
    const lasttime = rawCursor ? Number(rawCursor) : 0;
    if (!Number.isSafeInteger(lasttime)) throw fail("unsupported", "无效的歌单分页游标");
    let cat;
    try { cat = decodeURIComponent(rawCat); } catch { throw fail("unsupported", "无效的歌单分类"); }
    const params = { cat: cat || "全部", limit: PAGE_SIZE };
    if (Number.isSafeInteger(lasttime) && lasttime > 0) params.lasttime = lasttime;
    const data = await request("/api/playlist/highquality/list", params, { keepSession: true });
    const seenIds = new Set();
    const rawItems = [];
    const playlists = [];
    for (const item of data.playlists || []) {
      const id = validNumericID(item?.id);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      rawItems.push(item);
      playlists.push(toPlaylist(item));
    }
    mergeDiscoveryArt(rawItems.map((item, index) => ({
      url: playlists[index].imageUrl,
      title: playlists[index].name,
      description: playlists[index].description,
      tags: item.tags,
    })));
    const nextLasttime = Number(data.lasttime);
    const hasNext = Boolean(data.more) &&
      playlists.length > 0 &&
      Number.isSafeInteger(nextLasttime) &&
      nextLasttime > 0 &&
      (!Number.isSafeInteger(lasttime) || lasttime <= 0 || nextLasttime < lasttime);
    return {
      title: `${cat || "全部"} · 精选歌单`,
      sections: [{
        playlists,
        empty: "暂时没有该分类的精选歌单",
        morePage: hasNext ? `square:tag:${encodeURIComponent(cat || "全部")}:${nextLasttime}` : "",
      }],
    };
  }
  if (/^dj:\d+$/.test(page)) {
    const uid = idOf(page.slice(3));
    const data = await request("/api/djradio/get/byuser/v1", {}, {
      form: new URLSearchParams({ userId: uid, limit: "100", offset: "0" }).toString(),
      keepSession: true,
    });
    const shows = (data.djRadios || []).map(toShow);
    const dj = data.djRadios?.[0]?.dj;
    return {
      title: dj?.nickname || "播客主播",
      subtitle: shows.length ? `共 ${shows.length} 个播客` : "网易云播客主播",
      imageUrl: artworkURL(dj?.avatarUrl),
      sections: [{ shows, empty: "该主播暂无公开播客" }],
    };
  }
  if (page === "followed:artists") {
    const artists = await followedArtists();
    return {
      title: "关注的歌手",
      subtitle: artists.length ? `共关注 ${artists.length} 位歌手` : "网易云音乐",
      sections: [{ artists, empty: "还没有关注的歌手" }],
    };
  }
  if (page === "recent") {
    await requireAccount();
    const tracks = await recent();
    return {
      title: "最近播放",
      subtitle: tracks.length ? `最近听过的 ${tracks.length} 首歌曲` : "网易云音乐",
      sections: [{ tracks, empty: "暂无最近播放记录" }],
    };
  }
  if (/^cloud:\d+$/.test(page)) {
    await requireAccount();
    const offset = pageOffset(Number(page.slice(6)));
    const data = await request("/api/v1/cloud/get", { limit: PAGE_SIZE, offset }, { keepSession: true });
    if (!Array.isArray(data.data)) throw new Error("网易云未返回有效的云盘列表");
    const tracks = data.data.map(item => {
      // Private cloud songs may not exist in the public detail catalogue.
      const song = item.simpleSong || {};
      const track = toTrack({ ...song, id: item.songId, name: item.songName || song.name });
      if (!song.privilege) track.unavailable = false; // Stream still enforces access/trial checks.
      return track;
    });
    if (data.hasMore && !tracks.length) throw new Error("网易云未返回完整的云盘列表");
    return { title: "音乐云盘", sections: [{ tracks, empty: "云盘暂无歌曲", morePage: data.hasMore ? `cloud:${offset + tracks.length}` : "" }] };
  }
  if (page === "record:week" || page === "record:all") {
    const profile = await requireAccount();
    const week = page === "record:week";
    const data = await request("/api/v1/play/record", { uid: profile.id, type: week ? 1 : 0 }, { keepSession: true });
    const entries = data[week ? "weekData" : "allData"];
    if (!Array.isArray(entries)) throw new Error("网易云未返回有效的听歌排行");
    return { title: week ? "最近一周 · 听歌排行" : "所有时间 · 听歌排行", sections: [{ tracks: entries.filter(item => item.song?.id).map(item => toTrack(item.song)), empty: "暂无听歌记录" }] };
  }
  if (page === "discovery") {
    const activeSession = currentSession();
    const generation = epoch;
    if (activeSession.cookies.MUSIC_U) {
      try {
        const playlists = await personalizedRecommendPlaylists(activeSession, generation);
        if (playlists.length) return { title: "推荐歌单", sections: [{ playlists, empty: "暂时没有推荐歌单" }] };
      } catch (error) {
        if (error.code === "signIn") throw error;
        checkAccountSession(activeSession, generation);
      }
    }
    return { title: "推荐歌单", sections: [{ playlists: await discoveryPlaylists(activeSession), empty: "暂时没有推荐歌单" }] };
  }
  if (page === "radar") {
    // NetEase's dynamic playlist is selected for the signed-in listener.
    // Never label its anonymous response as someone's personal radar.
    await requireAccount();
    const radar = await playlist({ id: PRIVATE_RADAR });
    return { title: "私人雷达", subtitle: radar.name, sections: [{ tracks: radar.tracks }] };
  }
  if (page === "daily") {
    const activeSession = currentSession();
    const generation = epoch;
    await requireAccount();
    checkAccountSession(activeSession, generation);
    const tracks = await dailyRecommendTracks(activeSession, generation);
    checkAccountSession(activeSession, generation);
    const edition = dailyEditionInfo(recentDailyServerDay());
    return {
      title: edition.pageTitle,
      subtitle: formatDailySubtitle(edition),
      sections: [{ tracks, empty: "暂时没有每日推荐歌曲" }],
    };
  }
  if (page === "daily:categories") {
    const activeSession = currentSession();
    const generation = epoch;
    await requireAccount();
    checkAccountSession(activeSession, generation);
    const data = await request("/api/homepage/daily/song/config/get", {}, { session: activeSession, keepSession: true });
    checkAccountSession(activeSession, generation);
    const categories = data.data?.categorys || [];
    const totalTags = categories.reduce((count, category) => count + (category.tagVOList || [])
      .filter(tag => validNumericID(tag?.tagId) && String(tag?.tagName || "").trim()).length, 0);
    const targetPool = Math.max(40, totalTags);
    if (totalTags > 0 && (discoveryArt?.length || 0) < targetPool) {
      await ensureCoverPool(targetPool, activeSession, generation);
      checkAccountSession(activeSession, generation);
    }
    const artPool = discoveryArt || [];
    const reservedCountByUrl = new Map();
    for (const category of categories) {
      for (const tag of category.tagVOList || []) {
        const tagId = validNumericID(tag?.tagId);
        const official = tagId ? dailyTagOfficialCovers.get(tagId) : "";
        if (official) reservedCountByUrl.set(official, (reservedCountByUrl.get(official) || 0) + 1);
      }
    }
    const usedCategoryCovers = new Set();
    let fallbackCursor = 0;
    const pickCategoryCover = (tagId, tagName) => {
      const official = dailyTagOfficialCovers.get(tagId);
      if (official) {
        const remaining = (reservedCountByUrl.get(official) || 0) - 1;
        if (remaining > 0) reservedCountByUrl.set(official, remaining);
        else reservedCountByUrl.delete(official);
        if (!usedCategoryCovers.has(official)) {
          usedCategoryCovers.add(official);
          return official;
        }
      }
      if (!artPool.length) return "";
      const keywords = categoryKeywordsFor(tagName);
      const nonReserved = artPool.filter(entry => !reservedCountByUrl.has(entry.url));
      const basePool = nonReserved.length ? nonReserved : artPool;
      const available = basePool.filter(entry => !usedCategoryCovers.has(entry.url));
      const pool = available.length ? available : basePool;
      let best = null;
      let bestScore = 0;
      for (const entry of pool) {
        const score = scoreArtForCategory(entry, tagName, keywords);
        if (score > bestScore) {
          bestScore = score;
          best = entry;
        }
      }
      if (best) {
        usedCategoryCovers.add(best.url);
        return best.url;
      }
      const mismatch = CALM_TAG_PATTERN.test(tagName)
        ? NICHE_MISMATCH_PATTERNS.calm
        : INTENSE_TAG_PATTERN.test(tagName)
          ? NICHE_MISMATCH_PATTERNS.intense
          : null;
      if (mismatch) {
        const isSafe = entry => !mismatch.test(`${entry.title} ${entry.description} ${entry.tags.join(" ")}`);
        const safe = pool.find(isSafe) || (pool !== basePool ? basePool.find(isSafe) : null);
        if (safe) {
          usedCategoryCovers.add(safe.url);
          return safe.url;
        }
      }
      if (available.length) {
        usedCategoryCovers.add(available[0].url);
        return available[0].url;
      }
      return basePool[fallbackCursor++ % basePool.length].url;
    };
    const sections = categories.map(category => {
      const links = (category.tagVOList || [])
        .filter(tag => validNumericID(tag?.tagId) && String(tag?.tagName || "").trim())
        .map(tag => {
          const tagId = validNumericID(tag.tagId);
          const catId = validNumericID(tag.categoryId) || validNumericID(category.categoryId);
          if (catId) dailyCategoryByTag.set(tagId, catId);
          const link = {
            title: String(tag.tagName).trim(),
            page: catId ? `daily:tag:${tagId}:${catId}` : `daily:tag:${tagId}`,
          };
          const imageUrl = pickCategoryCover(tagId, link.title);
          if (imageUrl) link.imageUrl = imageUrl;
          return link;
        });
      return links.length ? { title: category.categoryName || "分类", links } : null;
    }).filter(Boolean);
    return {
      title: "分类日推",
      subtitle: "按曲风、语种、情绪与场景浏览个性化日推",
      sections: sections.length ? sections : [{ title: "分类日推", empty: "暂时没有可用的日推分类" }],
    };
  }
  const tagMatch = /^daily:tag:(\d+)(?::(\d+))?$/.exec(page);
  if (tagMatch) {
    const activeSession = currentSession();
    const generation = epoch;
    await requireAccount();
    checkAccountSession(activeSession, generation);
    const tagId = idOf(tagMatch[1]);
    const explicitCategoryId = tagMatch[2] ? idOf(tagMatch[2]) : "";
    const cachedCategoryId = !explicitCategoryId ? (dailyCategoryByTag.get(tagId) || "") : "";
    const inferred = !explicitCategoryId && !cachedCategoryId ? Math.floor(Number(tagId) / 10000) * 1000 : 0;
    const requestCategoryId = explicitCategoryId || cachedCategoryId || (inferred >= 1000 ? String(inferred) : "");
    const strictCategoryId = explicitCategoryId || cachedCategoryId;
    const cacheKey = `daily:tag:${tagId}:${requestCategoryId}:${strictCategoryId ? "strict" : "legacy"}`;
    const ttl = Math.min(10 * 60 * 1000, dailyEditionInfo().msUntilRefresh);
    return cachedPage(cacheKey, ttl, async () => {
      const data = await request("/api/homepage/category/daily/song/list", {
        source: "homepage", categoryId: requestCategoryId, tagId, songId: "0",
      }, { session: activeSession, keepSession: true });
      checkAccountSession(activeSession, generation);
      const tags = data.data?.tags;
      const returned = Array.isArray(tags?.tagVOList) ? tags.tagVOList : [];
      const matched = returned.find(tag => validNumericID(tag?.tagId) === tagId && String(tag?.tagName || "").trim());
      const categoryOk = !strictCategoryId || tags?.categoryId == null || String(tags.categoryId) === strictCategoryId;
      if (!matched || !categoryOk || !Array.isArray(data.data?.dailySongs)) {
        throw fail("unavailable", "暂时没拿到这个分类的推荐，请稍后重试");
      }
      const rawSongs = data.data.dailySongs;
      const songs = rawSongs.filter(song => validNumericID(song?.id));
      if (rawSongs.length > 0 && songs.length === 0) {
        throw fail("unavailable", "暂时没拿到这个分类的推荐，请稍后重试");
      }
      const tracks = (await songDetails(songs.map(song => song.id), songs, {
        session: activeSession, keepSession: true, reuseDetails: true,
      })).map(toTrack);
      checkAccountSession(activeSession, generation);
      return {
        title: `${String(matched.tagName).trim()} · 分类日推`,
        sections: [{ tracks, empty: "暂时没有该分类的每日推荐" }],
      };
    });
  }
  if (/^playlist:\d+$/.test(page)) {
    const pl = await playlist({ id: page.slice(9) });
    return {
      title: pl.name,
      subtitle: pl.owner || "精选歌单",
      description: pl.description,
      imageUrl: pl.imageUrl,
      sections: [{ tracks: pl.tracks, empty: "歌单暂无歌曲" }],
    };
  }
  if (page === "recommendations") {
    const activeSession = currentSession();
    const generation = epoch;
    await requireAccount();
    checkAccountSession(activeSession, generation);
    const playlists = await personalizedRecommendPlaylists(activeSession, generation);
    return { title: "个性化歌单", sections: [{ playlists, empty: "暂时没有推荐歌单" }] };
  }
  if (page !== "charts") throw fail("unsupported", "没有这个页面");
  return loadCharts();
}

async function loadCharts() {
  const activeSession = currentSession();
  const generation = epoch;
  const options = { session: activeSession, keepSession: true };
  const [modern, legacy] = await Promise.allSettled([
    request("/api/toplist/detail/v2", {}, options),
    request("/api/toplist/detail", {}, options),
  ]);
  for (const result of [modern, legacy]) {
    if (result.reason?.code === "signIn") throw result.reason;
  }
  checkAccountSession(activeSession, generation);
  const groups = modern.value?.data;
  const list = legacy.value?.list;
  const remaining = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const id = validNumericID(item?.id);
    if (!id || remaining.has(id) || !item.name || SPONSORED_CHART_PATTERN.test(item.name)) continue;
    remaining.set(id, item);
  }

  const sections = [];
  const seen = new Set();
  // Recommendations repeat charts from their own categories. Give those
  // categories first choice and keep recommendations unique to TOPPING.
  const categories = Array.isArray(groups) ? groups.filter(g => g?.name && Array.isArray(g.list)) : [];
  const ordered = categories.filter(g => g.categoryCode !== "TOPPING")
    .concat(categories.filter(g => g.categoryCode === "TOPPING"));
  for (const group of ordered) {
    const playlists = [];
    for (const item of group.list) {
      const id = validNumericID(item?.id);
      if (!id || seen.has(id)) continue;
      if (item.canPlay === false || (item.targetType && item.targetType !== "PLAYLIST") ||
          SPONSORED_CHART_PATTERN.test(item.name || "")) {
        remaining.delete(id);
        continue;
      }
      if (item.targetType !== "PLAYLIST" || item.canPlay !== true || !item.name) continue;
      const metadata = remaining.get(id);
      playlists.push(toPlaylist({ ...metadata, id, name: item.name, coverImgUrl: item.coverUrl || metadata?.coverImgUrl }));
      seen.add(id);
      remaining.delete(id);
    }
    if (playlists.length) sections.push({ title: group.name, playlists });
  }
  if (!sections.length) {
    if (!Array.isArray(list) && !categories.length) {
      throw legacy.reason || modern.reason || new Error("网易云返回了无效的排行榜数据");
    }
    sections.push(...legacyChartSections(remaining.values()));
  } else if (remaining.size) {
    sections.push({ title: "更多榜单", playlists: [...remaining.values()].map(toPlaylist) });
  }
  return {
    title: "排行榜",
    subtitle: "网易云音乐 · 官方与特色榜单",
    sections: sections.length ? sections : [{ playlists: [], empty: "暂时没有排行榜" }],
  };
}

function legacyChartSections(sourceCharts) {
  const official = [];
  const globalCharts = [];
  const genreCharts = [];
  for (const item of sourceCharts) {
    const name = item.name || "";
    const mapped = toPlaylist(item);
    if (OFFICIAL_CHART_NAMES.has(name) || item.ToplistType) {
      official.push(mapped);
    } else if (GLOBAL_CHART_PATTERN.test(name)) {
      globalCharts.push(mapped);
    } else {
      genreCharts.push(mapped);
    }
  }
  const chartSections = [];
  if (official.length) chartSections.push({ title: "官方榜", playlists: official });
  if (genreCharts.length) chartSections.push({ title: "曲风与特色榜", playlists: genreCharts });
  if (globalCharts.length) chartSections.push({ title: "全球与语种榜", playlists: globalCharts });
  return chartSections;
}

export async function playlists() {
  const activeSession = currentSession();
  const generation = epoch;
  const profile = await account();
  if (!profile) return [];
  checkAccountSession(activeSession, generation);
  // Return all pages instead of silently dropping subscriptions after 200.
  const result = [];
  for (let offset = 0; ; offset += 200) {
    const data = await request("/api/user/playlist", { uid: profile.id, limit: 200, offset }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    const items = data.playlist || [];
    result.push(...items.map(toPlaylist));
    if (!data.more || items.length < 200) return result;
    if (offset >= 1800) throw new Error("账号歌单超过首版支持的 2000 个，暂时无法完整加载");
  }
}

export async function playlist({ id }) {
  const activeSession = currentSession();
  const generation = epoch;
  const data = await request("/api/v6/playlist/detail", { id: idOf(id), n: PLAYLIST_LIMIT }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  if (!data.playlist) throw fail("unavailable", "歌单不存在或当前账号无权访问");
  const source = data.playlist;
  const rawTrackIds = Array.isArray(source.trackIds) ? source.trackIds : null;
  const ids = (rawTrackIds || source.tracks || []).slice(0, PLAYLIST_LIMIT).map((track) => track.id);
  const result = toPlaylist(source);
  result.tracks = (await songDetails(ids, source.tracks || [], {
    session: activeSession, keepSession: true, reuseDetails: true, privileges: data.privileges,
  })).map(toTrack);
  checkAccountSession(activeSession, generation);
  if (rawTrackIds && rawTrackIds.length >= (source.trackCount || 0)) {
    const normalized = rawTrackIds.map(track => validNumericID(track?.id)).filter(Boolean);
    if (normalized.length === rawTrackIds.length && normalized.length >= (source.trackCount || 0)) {
      rememberPlaylistOrder(activeSession, source.id, normalized);
    }
  }
  if (source.trackCount > PLAYLIST_LIMIT) {
    result.description += `\n本版本载入前 ${PLAYLIST_LIMIT} 首（歌单共 ${source.trackCount} 首）。`;
  }
  return result;
}

// Some subscription responses ignore offset. Recover via a larger prefix,
// but only claim completeness when the server explicitly ends the list.
async function completeShowPrefix(previousSize, limit) {
  for (;;) {
    const data = await request("/api/djradio/get/subed", { limit, offset: 0, total: "true" }, { keepSession: true });
    if (!Array.isArray(data.djRadios)) throw new Error("网易云未返回有效的播客订阅列表");
    const unique = new Map(data.djRadios.map(item => [String(item.id), { ...toShow(item), subscribed: true }]));
    if (data.hasMore === false) return [...unique.values()];
    if (unique.size <= previousSize || limit >= 2000) throw new Error("网易云未返回完整的播客订阅列表，请稍后重试");
    previousSize = unique.size;
    limit = Math.min(2000, limit * 2);
  }
}

export async function shows() {
  await requireAccount();
  const result = new Map();
  let duplicatePages = 0;
  for (let offset = 0; offset < 2000;) {
    const data = await request("/api/djradio/get/subed", { limit: 100, offset, total: "true" }, { keepSession: true });
    const items = data.djRadios || [];
    const previousSize = result.size;
    for (const item of items) result.set(String(item.id), { ...toShow(item), subscribed: true });
    if (!data.hasMore) return [...result.values()];
    // A changing subscription list can overlap a page. Advance by the raw
    // count once, then recover via a bounded prefix if offset stays stuck.
    duplicatePages = result.size === previousSize ? duplicatePages + 1 : 0;
    if (!items.length || duplicatePages > 1) {
      return completeShowPrefix(result.size, Math.min(2000, Math.max(200, offset * 2)));
    }
    offset += items.length;
  }
  throw new Error("播客订阅超过本版本支持的 2000 个，暂时无法完整加载");
}

export async function show({ id, offset = 0 }) {
  id = idOf(id);
  offset = pageOffset(offset);
  const [detail, programs] = await Promise.all([
    request("/api/djradio/v2/get", { id }, { keepSession: true }),
    request("/api/dj/program/byradio", { radioId: id, limit: PAGE_SIZE, offset, asc: "false" }, { keepSession: true }),
  ]);
  if (!detail.data || String(detail.data.id) !== id) throw fail("unavailable", "播客不存在或当前账号无权访问");
  return {
    show: toShow(detail.data),
    episodes: (programs.programs || []).map(program => toEpisode(program, detail.data)),
    more: !!programs.more,
  };
}

export async function album({ id }) {
  id = idOf(id);
  const activeSession = currentSession();
  const generation = epoch;
  const data = await request(`/api/v1/album/${id}`, {}, { session: activeSession });
  if (!data.album) throw fail("unavailable", "专辑不可用");
  const result = toAlbum(data.album);
  if (activeSession.cookies.MUSIC_U) {
    try {
      const dynamic = await request("/api/album/detail/dynamic", { id }, {
        session: activeSession, keepSession: true,
      });
      checkAccountSession(activeSession, generation);
      if (typeof dynamic.isSub === "boolean") result.saved = dynamic.isSub;
    } catch (error) {
      if (error.code === "signIn") throw error;
      checkAccountSession(activeSession, generation);
    }
  }
  return {
    album: result,
    tracks: (await songDetails((data.songs || []).map((song) => song.id), data.songs || [], {
      session: activeSession,
    })).map(toTrack),
  };
}

export async function savedAlbums({ offset = 0 }) {
  offset = pageOffset(offset);
  const activeSession = currentSession();
  const generation = epoch;
  await requireAccount();
  checkAccountSession(activeSession, generation);
  const data = await request("/api/album/sublist", { limit: PAGE_SIZE, offset, total: "true" }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  const albums = (data.data || []).map(item => ({ ...toAlbum(item), saved: true }));
  return { albums, more: !!data.hasMore && albums.length > 0 };
}

function updateSubscription(resource, id, path, params) {
  return orderedWrite(`${resource}:${Number(id)}`, async (activeSession, generation) => {
    await eapi(path, params, { session: activeSession, keepSession: true });
    checkAccountSession(activeSession, generation);
    invalidateSessionPages(activeSession);
  });
}

export async function saveAlbum({ id, on }) {
  const aid = idOf(id);
  return updateSubscription("album", aid, on ? "/api/album/sub" : "/api/album/unsub", { id: aid });
}

export async function followArtist({ id, on }) {
  const aid = idOf(id);
  return updateSubscription("artist", aid, on ? "/api/artist/sub" : "/api/artist/unsub", {
    artistId: aid, artistIds: JSON.stringify([aid]),
  });
}

export async function savePlaylist({ id, on }) {
  const pid = idOf(id);
  return updateSubscription("playlist", pid, on ? "/api/playlist/subscribe" : "/api/playlist/unsubscribe", { id: pid });
}

export async function subscribeShow({ id, on }) {
  const sid = idOf(id);
  return updateSubscription("show", sid, on ? "/api/djradio/sub" : "/api/djradio/unsub", { id: sid });
}

async function artistAlbums(id) {
  // The host has no artist-album pagination action. Collect every page here,
  // advancing by raw page length so overlapping albums do not shift offsets.
  const albums = new Map();
  for (let offset = 0; offset < 10000;) {
    const data = await request(`/api/artist/albums/${id}`, { limit: 200, offset });
    const items = data.hotAlbums || [];
    const previousSize = albums.size;
    for (const item of items) albums.set(String(item.id), toAlbum(item));
    if (!data.more) return [...albums.values()];
    if (!items.length || albums.size === previousSize) {
      throw new Error("网易云未返回完整的歌手专辑列表，请稍后重试");
    }
    offset += items.length;
  }
  throw new Error("歌手专辑过多，暂时无法完整加载");
}

export async function artist({ id }) {
  id = idOf(id);
  const [detail, albums] = await Promise.all([
    request(`/api/v1/artist/${id}`), artistAlbums(id),
  ]);
  if (!detail.artist) throw fail("unavailable", "歌手不可用");
  return {
    artist: toArtist(detail.artist), albums,
    tracks: (await songDetails((detail.hotSongs || []).map((song) => song.id), detail.hotSongs || [])).map(toTrack),
  };
}

async function retryTransientRisk(fn, activeSession, generation) {
  const delays = [700, 2100];
  for (let attempt = 0; ; attempt++) {
    checkAccountSession(activeSession, generation);
    try {
      return await fn();
    } catch (error) {
      if (![460, -460, 405].includes(error.neteaseCode) || attempt >= delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

function checkLikes(activeSession, generation, revision) {
  checkAccountSession(activeSession, generation);
  if (revision !== likedRevision) throw new Error("喜欢状态已更新，请重试");
}

async function likedIDs(activeSession, generation, revision) {
  const profile = await requireAccount();
  checkLikes(activeSession, generation, revision);
  if (likedCache && likedCache.uid === profile.id && Date.now() - likedCache.at < 60000) return likedCache.ids;
  return sharedRead(`likes:${revision}`, async () => {
    const data = await retryTransientRisk(
      () => eapi("/api/song/like/get", { uid: profile.id }, { session: activeSession, keepSession: true }),
      activeSession, generation,
    );
    checkLikes(activeSession, generation, revision);
    const ids = (data.ids || []).map(String);
    likedCache = { uid: profile.id, ids, at: Date.now() };
    return ids;
  });
}

export async function liked({ offset = 0 }) {
  offset = pageOffset(offset);
  const activeSession = currentSession();
  const generation = epoch;
  const revision = likedRevision;
  const ids = await likedIDs(activeSession, generation, revision);
  checkLikes(activeSession, generation, revision);
  const songs = await songDetails(ids.slice(offset, offset + PAGE_SIZE), [], { session: activeSession, keepSession: true });
  checkLikes(activeSession, generation, revision);
  return { tracks: songs.map(toTrack), more: offset + PAGE_SIZE < ids.length };
}

export async function isLiked({ ids }) {
  const identities = ids.map(id => ({ id, ...trackIdentity(id) }));
  const result = Object.fromEntries(ids.map(id => [id, false]));
  const activeSession = currentSession();
  if (!activeSession.cookies.MUSIC_U) return result;
  const generation = epoch;
  const revision = likedRevision;
  const songs = identities.some(item => !item.program)
    ? new Set(await likedIDs(activeSession, generation, revision)) : null;
  checkLikes(activeSession, generation, revision);
  // Program IDs are separate from song likes. Only remember confirmed actions
  // for this login, since the episode list can return just the total like count.
  for (const item of identities) result[item.id] = item.program ? likedPrograms.has(item.program) : songs.has(item.audio);
  return result;
}

export async function like({ id, on }) {
  const identity = trackIdentity(id);
  if (identity.program) throw fail("unsupported", "暂不支持喜欢或取消喜欢播客节目");
  return orderedWrite(`like:${Number(identity.audio)}`, async (activeSession, generation) => {
    await retryTransientRisk(
      () => eapi("/api/radio/like", { alg: "itembased", trackId: identity.audio, like: String(!!on), time: "3" }, {
        session: activeSession, keepSession: true,
      }),
      activeSession, generation,
    );
    checkAccountSession(activeSession, generation);
    likedRevision++;
    likedCache = null;
    invalidateSessionPages(activeSession);
  });
}

export async function likeEpisode({ id, on }) {
  const identity = trackIdentity(id);
  if (!identity.program) throw fail("unsupported", "仅支持点赞或取消点赞播客节目");
  return orderedWrite(`episode:${identity.program}`, async (activeSession, generation) => {
    await retryTransientRisk(
      () => eapi(on ? "/api/resource/like" : "/api/resource/unlike", { threadId: identity.thread }, {
        session: activeSession, keepSession: true,
      }),
      activeSession, generation,
    );
    checkAccountSession(activeSession, generation);
    if (on) likedPrograms.add(identity.program);
    else likedPrograms.delete(identity.program);
    invalidateSessionPages(activeSession);
  });
}

function checkAccountSession(activeSession, generation) {
  if (generation !== epoch || activeSession !== session) {
    throw new Error("账号状态已改变，请重试");
  }
}

async function submitPlaylistTracks(op, id, ids, activeSession, generation) {
  checkAccountSession(activeSession, generation);
  const form = new URLSearchParams({ op, pid: id, imme: "true", trackIds: JSON.stringify(ids.map(Number)) });
  if (activeSession.cookies.__csrf) form.set("csrf_token", activeSession.cookies.__csrf);
  try {
    const data = await request("/api/playlist/manipulate/tracks", {}, {
      session: activeSession, form: form.toString(), keepSession: true, codes: [200, 502],
    });
    checkAccountSession(activeSession, generation);
    return data;
  } catch (error) {
    // Preserve signIn so the host can offer login; a content 401 keeps session.
    error.message = `${op === "add" ? "添加到歌单" : "移出歌单"}失败：${error.message}`;
    throw error;
  }
}

async function playlistTrackIDs(id, activeSession, generation) {
  checkAccountSession(activeSession, generation);
  const data = await request("/api/v6/playlist/detail", { id, n: PLAYLIST_LIMIT }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  const source = data.playlist;
  if (String(source?.id) !== id || !Array.isArray(source.trackIds) || source.trackIds.length < source.trackCount) {
    throw new Error("无法确认歌单的完整歌曲列表，请刷新后重试");
  }
  return new Set(source.trackIds.map(track => String(track.id)));
}

async function manipulatePlaylistTracks(op, id, trackIds) {
  const pid = String(Number(idOf(id)));
  if (trackIds == null) trackIds = [];
  if (!Array.isArray(trackIds)) throw new Error("无效的歌曲列表");
  const ids = [...new Set(trackIds.map(value => {
    const identity = trackIdentity(value);
    if (identity.program) throw fail("unsupported", "暂不支持将播客节目添加到歌曲歌单或从中移除");
    return String(Number(identity.audio));
  }))];
  if (!ids.length) return;
  return orderedWrite(`playlist:${Number(pid)}`, async (activeSession, generation) => {
    let data = await submitPlaylistTracks(op, pid, ids, activeSession, generation);
    if (op === "add" && Number(data.code) === 502) {
      // A duplicate rejects the whole batch. Only retry songs proved absent;
      // never treat an unexplained 502 or a concurrent edit as successful.
      const present = await playlistTrackIDs(pid, activeSession, generation);
      const missing = ids.filter(trackID => !present.has(trackID));
      if (!missing.length) {
        throw fail("duplicate", ids.length === 1 ? "这首歌已经在这个歌单里了" : "这些歌曲已经在这个歌单里了");
      }
      if (missing.length < ids.length) {
        data = await submitPlaylistTracks(op, pid, missing, activeSession, generation);
      }
    }
    if (Number(data.code) !== 200) {
      throw new Error(`${op === "add" ? "添加到歌单" : "移出歌单"}未完成（${data.code}），请刷新歌单后重试`);
    }
    likedRevision++;
    likedCache = null;
    if (op === "del") {
      const existing = playlistOrders.get(activeSession)?.get(pid);
      if (existing) {
        const removed = new Set(ids);
        rememberPlaylistOrder(activeSession, pid, existing.filter(item => !removed.has(item)));
      }
    } else if (op === "add") {
      forgetPlaylistOrder(activeSession, pid);
    }
    invalidateSessionPages(activeSession);
  });
}

export async function createPlaylist({ name }) {
  const title = String(name || "").trim();
  if (!title) throw new Error("歌单名称不能为空");
  const activeSession = currentSession();
  const generation = epoch;
  const profile = await requireAccount();
  checkAccountSession(activeSession, generation);
  const data = await eapi("/api/playlist/create", {
    uid: profile.id, name: title, privacy: 0, type: "NORMAL",
  }, { session: activeSession, keepSession: true });
  checkAccountSession(activeSession, generation);
  const created = data.playlist || { id: data.id, name: title, creator: { userId: profile.id, nickname: profile.name } };
  if (!validNumericID(created.id)) throw new Error("网易云未返回新建歌单信息");
  invalidateSessionPages(activeSession);
  return { ...toPlaylist(created), mine: true };
}

export async function renamePlaylist({ id, name }) {
  const pid = idOf(id);
  const title = String(name || "").trim();
  if (!title) throw new Error("歌单名称不能为空");
  return orderedWrite(`playlist:${Number(pid)}`, async (activeSession, generation) => {
    await eapi("/api/playlist/update/name", { id: pid, name: title }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    invalidateSessionPages(activeSession);
  });
}

export async function deletePlaylist({ id }) {
  const pid = idOf(id);
  return orderedWrite(`playlist:${Number(pid)}`, async (activeSession, generation) => {
    await eapi("/api/playlist/delete", { pid, ids: JSON.stringify([pid]) }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    forgetPlaylistOrder(activeSession, pid);
    invalidateSessionPages(activeSession);
  });
}

export async function addToPlaylist({ id, trackIds }) {
  await manipulatePlaylistTracks("add", id, trackIds);
}

export async function removeFromPlaylist({ id, trackIds }) {
  await manipulatePlaylistTracks("del", id, trackIds);
}

export async function movePlaylistTrack({ id, from, to, trackId }) {
  const pid = idOf(id);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < 0) {
    throw new Error("无效的歌曲排序位置");
  }
  if (from === to) return;
  return orderedWrite(`playlist:${Number(pid)}`, async (activeSession, generation) => {
    const detail = await request("/api/v6/playlist/detail", { id: pid, n: PLAYLIST_LIMIT }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    const source = detail.playlist;
    const ids = (source?.trackIds || []).map(track => validNumericID(track?.id)).filter(Boolean);
    if (String(source?.id) !== pid || ids.length < (source?.trackCount || 0)) {
      throw new Error("无法确认歌单的完整歌曲顺序，请刷新后重试");
    }
    const expected = playlistOrderMap(activeSession).get(pid);
    if (expected && (expected.length !== ids.length || expected.some((item, index) => item !== ids[index]))) {
      throw fail("conflict", "歌单已在其他设备更新，请刷新后重新拖动");
    }
    if (from >= ids.length || to >= ids.length) {
      throw new Error("无法确认歌单的完整歌曲顺序，请刷新后重试");
    }
    if (trackId !== undefined && trackId !== null && String(trackId) !== "" && validNumericID(trackId) !== ids[from]) {
      throw fail("conflict", "歌单已在其他设备更新，请刷新后重新拖动");
    }
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    await eapi("/api/playlist/manipulate/tracks", {
      op: "update", pid, trackIds: JSON.stringify(ids.map(Number)), imme: "true",
    }, { session: activeSession, keepSession: true });
    checkAccountSession(activeSession, generation);
    rememberPlaylistOrder(activeSession, pid, ids);
    invalidateSessionPages(activeSession);
  });
}

export async function comments({ trackId, offset = 0 }) {
  const identity = trackIdentity(trackId);
  offset = pageOffset(offset);
  const activeSession = currentSession();
  if (!commentSnapshot || commentSnapshot.thread !== identity.thread ||
      commentSnapshot.session !== activeSession || commentSnapshot.epoch !== epoch || offset === 0) {
    const capturedEpoch = epoch;
    let hot;
    try {
      hot = await request(`/api/v1/resource/hotcomments/${identity.thread}`, {
        rid: identity.program || identity.audio, limit: 20, offset: 0, beforeTime: 0,
      }, { session: activeSession, keepSession: true });
    } catch (error) {
      // The optional hot block must not hide chronological comments during an outage.
      // Keep auth errors and rate limits visible.
      if (capturedEpoch !== epoch || activeSession !== session ||
          !(error.httpStatus >= 500 && error.httpStatus < 600)) throw error;
      hot = {};
    }
    if (capturedEpoch !== epoch || activeSession !== session) throw new Error("账号状态已改变，请重试");
    const items = (hot.hotComments || []).slice().sort((a, b) => (b.likedCount || 0) - (a.likedCount || 0)).slice(0, 20);
    const unique = new Map(items.map(item => [String(item.commentId), item]));
    commentSnapshot = {
      thread: identity.thread, session: activeSession, epoch,
      items: [...unique.values()], seen: new Set(unique.keys()),
      cursor: 0, beforeTime: 0, lastTime: 0, more: true, total: 0,
    };
  }
  const state = commentSnapshot;
  // Host offsets count displayed comments, not raw chronological records.
  // Retain both cursors so overlap with hot comments never skips a record.
  // NetEase caps offset-only pagination at 1000; switch to beforeTime once
  // the raw offset reaches that window so long threads keep loading.
  const pending = (state.pending || Promise.resolve()).catch(() => {}).then(async () => {
    let stagnantPages = 0;
    for (let pages = 0; state.items.length < offset + PAGE_SIZE && state.more; pages++) {
      if (pages >= 50) throw new Error("评论分页过多，请重新打开评论后重试");
      const useBeforeTime = state.beforeTime > 0 || (state.cursor >= 990 && state.lastTime > 0);
      const params = useBeforeTime
        ? { limit: PAGE_SIZE, offset: 0, beforeTime: state.beforeTime || state.lastTime }
        : { limit: PAGE_SIZE, offset: state.cursor };
      const data = await request(`/api/v1/resource/comments/${identity.thread}`, params, {
        session: activeSession, keepSession: true,
      });
      if (!Array.isArray(data.comments) || (data.more && !data.comments.length)) throw new Error("网易云未返回完整的评论列表");
      const previousSize = state.items.length;
      let oldestTime = 0;
      for (const item of data.comments) {
        const id = String(item.commentId);
        if (!state.seen.has(id)) { state.seen.add(id); state.items.push(item); }
        const time = Number(item?.time);
        if (Number.isSafeInteger(time) && time > 0) {
          oldestTime = oldestTime ? Math.min(oldestTime, time) : time;
        }
      }
      stagnantPages = state.items.length === previousSize ? stagnantPages + 1 : 0;
      if (data.more && stagnantPages >= 2) throw new Error("网易云未返回完整的评论列表，请稍后重试");
      if (useBeforeTime) {
        if (oldestTime > 0) state.beforeTime = oldestTime;
      } else {
        state.cursor += data.comments.length;
      }
      if (oldestTime > 0) state.lastTime = oldestTime;
      state.more = !!data.more;
      state.total = data.total || state.items.length;
    }
  });
  state.pending = pending;
  try { await pending; }
  finally { if (state.pending === pending) state.pending = null; }
  if (state.session !== session || state.epoch !== epoch) throw new Error("账号状态已改变，请重试");
  return { comments: state.items.slice(offset, offset + PAGE_SIZE).map(toComment), total: state.total, more: offset + PAGE_SIZE < state.items.length || state.more };
}

export async function likeComment({ trackId, commentId, on }) {
  const identity = trackIdentity(trackId);
  const cid = idOf(commentId);
  const activeSession = currentSession();
  const generation = epoch;
  await requireAccount();
  checkAccountSession(activeSession, generation);
  await eapi(on ? "/api/v1/comment/like" : "/api/v1/comment/unlike", {
    threadId: identity.thread, commentId: cid,
  }, { session: activeSession, keepSession: true });
  checkAccountSession(activeSession, generation);
  if (commentSnapshot && commentSnapshot.thread === identity.thread &&
      commentSnapshot.session === activeSession && commentSnapshot.epoch === generation) {
    const item = commentSnapshot.items.find(entry => String(entry.commentId) === cid);
    if (item && !!item.liked !== !!on) {
      item.liked = !!on;
      item.likedCount = Math.max(0, (Number(item.likedCount) || 0) + (on ? 1 : -1));
    }
  }
}

export async function postComment({ trackId, text }) {
  const identity = trackIdentity(trackId);
  const content = String(text || "").trim();
  if (!content) throw new Error("评论内容不能为空");
  const activeSession = currentSession();
  const generation = epoch;
  const profile = await requireAccount();
  checkAccountSession(activeSession, generation);
  const data = await eapi("/api/resource/comments/add", {
    threadId: identity.thread, content,
  }, { session: activeSession, keepSession: true });
  checkAccountSession(activeSession, generation);
  const raw = {
    commentId: data.comment?.commentId ?? Date.now(),
    content: data.comment?.content || content,
    time: data.comment?.time || Date.now(),
    likedCount: data.comment?.likedCount || 0,
    liked: !!data.comment?.liked,
    beReplied: data.comment?.beReplied,
    user: {
      nickname: data.comment?.user?.nickname || profile.name || "",
      avatarUrl: data.comment?.user?.avatarUrl || profile.imageUrl || "",
    },
  };
  if (commentSnapshot && commentSnapshot.thread === identity.thread &&
      commentSnapshot.session === activeSession && commentSnapshot.epoch === generation) {
    const id = String(raw.commentId);
    if (!commentSnapshot.seen.has(id)) {
      commentSnapshot.seen.add(id);
      commentSnapshot.items.unshift(raw);
      commentSnapshot.total++;
      commentSnapshot.cursor++;
    }
  }
  return toComment(raw);
}

// Word-timed lyrics (yrc) are served only by the desktop endpoint, and only
// to a signed-in listener: each line carries the span it is sung over, and
// each word, a character for CJK, its own. The web endpoint never carries
// them. A yrc row reads [start, length](start, length, 0)word…, times in
// milliseconds.
function parseYRC(text) {
  const lines = [];
  for (const row of String(text || "").split(/\r?\n/)) {
    const line = /^\[(\d+),(\d+)\](.*)$/.exec(row);
    if (!line) continue;
    const marks = [];
    const pattern = /\((\d+),(\d+),[^)]*\)/g;
    for (let mark; (mark = pattern.exec(line[3])); ) {
      marks.push({ at: mark.index, after: pattern.lastIndex, start: Number(mark[1]), end: Number(mark[1]) + Number(mark[2]) });
    }
    const words = marks
      .map((mark, i) => ({ start: mark.start, end: mark.end, text: line[3].slice(mark.after, marks[i + 1]?.at) }))
      .filter((word) => word.text);
    if (words.length) {
      lines.push({ start: Number(line[1]), end: Number(line[1]) + Number(line[2]), text: words.map((word) => word.text).join(""), words });
    }
  }
  return lines;
}

// A word-timed translation arrives as plain timed lines of its own; the one
// nearest to a line's start, within half a second, is that line's translation.
function alignTranslations(lines, timed) {
  const byTime = [];
  for (const row of String(timed || "").split(/\r?\n/)) {
    const text = row.replace(/\[\d+:\d+(?:\.\d+)?\]/g, "").trim();
    const pattern = /\[(\d+):(\d+)(?:\.(\d+))?\]/g;
    for (let match; (match = pattern.exec(row)); ) {
      byTime.push({ start: Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number((match[3] || "").padEnd(3, "0").slice(0, 3)), text });
    }
  }
  for (const line of lines) {
    const nearest = byTime
      .filter((item) => Math.abs(item.start - line.start) <= 500)
      .sort((a, b) => Math.abs(a.start - line.start) - Math.abs(b.start - line.start))[0];
    if (nearest?.text) line.translation = nearest.text;
  }
  return lines;
}

// What a desktop lyric answer becomes: word-timed lines when it has yrc, with
// the word-timed translation preferred and the line-wise one as the stand-in,
// and plain LRC otherwise.
function lyricAnswer(desktop, translation) {
  const lrc = desktop.lrc?.lyric || "";
  const lines = parseYRC(desktop.yrc?.lyric);
  if (!lines.length) return { lrc, translation };
  return { lines: alignTranslations(lines, desktop.ytlrc?.lyric || translation), lrc, translation };
}

export async function lyrics({ id }) {
  const identity = trackIdentity(id);
  if (identity.program) return { lrc: "", translation: "" };
  const activeSession = currentSession();
  const generation = epoch;
  const params = { id: identity.audio, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0 };
  const options = { session: activeSession, keepSession: true };
  const checkSession = () => {
    if (activeSession !== session || generation !== epoch) throw new Error("账号状态已改变，请重试");
  };
  const fromDesktop = async (translation = "") => {
    const desktop = await eapi("/api/song/lyric/v1", params, options);
    checkSession();
    return lyricAnswer(desktop, desktop.tlyric?.lyric || translation);
  };
  // Prefer word timing when signed in, but retain web lyrics if the desktop
  // service fails. Authentication and account changes must still propagate.
  let desktopAnswer, desktopError;
  if (activeSession.cookies.MUSIC_U) {
    try {
      desktopAnswer = await fromDesktop();
      if (desktopAnswer.lines || desktopAnswer.lrc.trim()) return desktopAnswer;
    } catch (error) {
      if (error.code === "signIn") throw error;
      checkSession();
      desktopError = error;
    }
  }
  const data = await request("/api/song/lyric", { id: identity.audio, lv: 1, tv: -1 }, options);
  checkSession();
  const lrc = data.lrc?.lyric || "";
  const translation = data.tlyric?.lyric || desktopAnswer?.translation || "";
  if (lrc.trim()) return { lrc, translation };
  // Carry the web translation into the desktop fallback, even when the web
  // response has no original lyrics. Do not retry a failed desktop lookup.
  if (desktopError) throw desktopError;
  if (!desktopAnswer) return fromDesktop(translation);
  return { lrc: "", translation };
}

export async function stream({ id, quality = "high" }) {
  id = trackIdentity(id).audio;
  if (!id) throw fail("unavailable", "该播客节目没有可播放的音频");
  const generation = epoch;
  const key = `${generation}:${id}:${quality}`;
  const pending = pendingStreams.get(key) || loadStream(id, quality, generation);
  pendingStreams.set(key, pending);
  try {
    const result = await pending;
    // Every waiter must recheck after resuming, including shared requests.
    if (generation !== epoch) throw new Error("账号状态已改变，请重试");
    return result;
  }
  finally { if (pendingStreams.get(key) === pending) pendingStreams.delete(key); }
}

export function setSetting() {}

async function loadStream(id, quality, generation) {
  const preferHires = typeof host?.setting === "function" && host.setting("preferHires") === "true";
  const level = { standard: "standard", high: "exhigh", lossless: preferHires ? "hires" : "lossless" }[quality] || "exhigh";
  const levels = quality === "lossless" && preferHires ? ["hires", "lossless"] : [level];
  let audio = null;
  for (let i = 0; i < levels.length; i++) {
    const targetLevel = levels[i];
    let data;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (generation !== epoch) throw new Error("账号状态已改变，请重试");
      try {
        data = await eapi("/api/song/enhance/player/url/v1", {
          ids: JSON.stringify([Number(id)]),
          level: targetLevel,
          encodeType: ["lossless", "hires"].includes(targetLevel) ? "flac" : "mp3",
        });
        break;
      } catch (error) {
        if (![460, -460].includes(error.neteaseCode)) throw error;
        if (attempt === 1) {
          const refused = new Error(`[${error.neteaseCode}] 网易云仍拒绝播放请求，请稍后再试，并在官方客户端确认该歌曲可正常播放`);
          refused.neteaseCode = error.neteaseCode;
          throw refused;
        }
        // One delayed retry of this read only, with the same device/account and
        // quality. Never retry account mutations or turn permission failures
        // into a different source, a preview, or a lower-quality success.
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    const candidate = (data.data || []).find((item) => String(item.id) === id);
    const usable = Boolean(
      candidate &&
      candidate.url &&
      (candidate.code === undefined || candidate.code === 200) &&
      candidate.freeTrialInfo == null
    );
    if (usable) {
      audio = candidate;
      break;
    }
    if (targetLevel === "hires" && i < levels.length - 1) {
      continue;
    }
    throw fail("unavailable", "当前账号无完整播放权限，或歌曲在当前地区不可用");
  }
  if (!audio) {
    throw fail("unavailable", "当前账号无完整播放权限，或歌曲在当前地区不可用");
  }
  const url = new URL(secureURL(audio.url));
  if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)*music\.126\.net$/i.test(url.hostname)) {
    throw fail("unavailable", "网易云返回了不支持的音频地址");
  }
  const type = String(audio.type || "mp3").toLowerCase();
  if (!["mp3", "flac", "ogg", "m4a", "mp4", "aac"].includes(type)) throw fail("unavailable", "该歌曲的音频格式暂不支持");
  return {
    url: url.toString(), type, size: audio.size || 0, bitRate: audio.br || 0,
    quality: ["lossless", "hires"].includes(audio.level) ? "lossless" : audio.level === "standard" ? "standard" : "high",
    gain: audio.gain || 0, peak: audio.peak || 0,
    headers: { "User-Agent": UA, Referer: `${SITE}/` },
  };
}

const SCENE_STATIONS = [
  { id: "SCENE:EXERCISE", subMode: "EXERCISE", name: "运动漫游", description: "高燃节奏，适合跑步健身" },
  { id: "SCENE:FOCUS", subMode: "FOCUS", name: "专注漫游", description: "轻缓沉浸，适合学习与工作" },
  { id: "SCENE:NIGHT_EMO", subMode: "NIGHT_EMO", name: "深夜 emo", description: "深夜独处，细腻情绪旋律" },
  { id: "SCENE:COMMUTE", subMode: "COMMUTE", name: "通勤漫游", description: "上下班路上的合拍歌单" },
  { id: "SCENE:SLEEP_HELP", subMode: "SLEEP_HELP", name: "助眠漫游", description: "舒缓宁静，伴你安心入睡" },
  { id: "SCENE:RELAX", subMode: "RELAX", name: "放松漫游", description: "轻松解压，放空片刻" },
];

// The host asks stationNext again as the queue runs out. These modes are
// NetEase's own recommendations, not a shuffle of the current local list.
// Returning more than 4 stations also enables MyGo's full cover-card grid UI.
function stationList() {
  return [
    { id: "DEFAULT", name: "私人漫游", description: "随心听，持续推荐你可能喜欢的歌曲" },
    { id: "HEART", name: "心动模式", description: "基于我喜欢的音乐持续穿插相似推荐" },
    { id: "FAMILIAR", name: "熟悉的歌", description: "回到熟悉的旋律" },
    { id: "EXPLORE", name: "新发现", description: "探索还没听过的音乐" },
    ...SCENE_STATIONS,
  ].map((station, index) => ({
    id: station.id,
    name: station.name,
    // Older hosts replace source errors with a generic toast, so keep the
    // prerequisite visible on the station card as well.
    description: `${station.description}。需在网易云 App 中开启「个性化服务」。`,
    imageUrl: discoveryCover(index),
  }));
}

export async function stations() {
  const activeSession = currentSession();
  const generation = epoch;
  if (discoveryCovers === null) {
    await ensureCoverPool(10, activeSession, generation);
  }
  return stationList();
}

function checkHeartAccount(activeSession, generation) {
  if (activeSession !== session || generation !== epoch) {
    throw new Error("账号状态已改变，请重试");
  }
}

async function startHeart(activeSession, generation, profile) {
  let likedPlaylist;
  for (let offset = 0; offset < 2000; offset += 200) {
    const data = await request("/api/user/playlist", { uid: profile.id, limit: 200, offset }, {
      session: activeSession, keepSession: true,
    });
    checkHeartAccount(activeSession, generation);
    if (!Array.isArray(data.playlist)) throw new Error("无法读取喜欢的音乐歌单");
    likedPlaylist = data.playlist.find(item => item && Number(item.specialType) === 5 &&
      String(item.creator?.userId) === profile.id);
    if (likedPlaylist) break;
    if (!data.more || data.playlist.length < 200) break;
  }
  if (!likedPlaylist) throw fail("unavailable", "未找到当前账号的喜欢歌单，暂时无法开启心动模式");
  const playlistID = idOf(likedPlaylist.id);
  const data = await request("/api/v6/playlist/detail", { id: playlistID, n: 1 }, {
    session: activeSession, keepSession: true,
  });
  checkHeartAccount(activeSession, generation);
  const playlist = data.playlist;
  if (!playlist || String(playlist.id) !== playlistID || Number(playlist.specialType) !== 5 ||
      String(playlist.creator?.userId) !== profile.id) {
    throw fail("unavailable", "无法确认当前账号的喜欢歌单");
  }
  const tracks = playlist.trackIds || playlist.tracks;
  if (!Array.isArray(tracks)) throw new Error("网易云未返回喜欢歌单的歌曲列表");
  if (!tracks.length) throw fail("unavailable", "喜欢歌单为空，请先在网易云喜欢一首歌曲");
  const seedTrack = tracks.find(track => track && /^\d+$/.test(String(track.id)) &&
    Number.isSafeInteger(Number(track.id)) && Number(track.id) > 0);
  if (!seedTrack) throw fail("unavailable", "喜欢歌单没有可用的种子歌曲");
  const seed = idOf(seedTrack.id);
  return { uid: profile.id, generation, playlistID, seed, last: seed, seen: [] };
}

async function loadHeart(activeSession, generation) {
  const profile = await requireAccount();
  checkHeartAccount(activeSession, generation);
  const state = heartState?.generation === generation && heartState.uid === profile.id
    ? heartState : await startHeart(activeSession, generation, profile);
  checkHeartAccount(activeSession, generation);
  const seen = new Set(state.seen);
  let cursor = state.last;
  // Advance over repeated batches, but do not loop indefinitely if the
  // service cannot supply a new recommendation or stops advancing its cursor.
  for (let attempt = 0; attempt < 3; attempt++) {
    const data = await eapi("/api/playmode/intelligence/list", {
      songId: cursor, startMusicId: state.seed, playlistId: state.playlistID,
      type: "fromPlayOne", count: 1,
    }, { session: activeSession, keepSession: true });
    checkHeartAccount(activeSession, generation);
    if (!Array.isArray(data.data)) throw new Error("网易云未返回有效的心动推荐列表");
    const songs = [];
    let nextCursor = cursor;
    for (const item of data.data) {
      // Removed songs can leave null entries or empty songInfo records.
      if (item == null) continue;
      if (typeof item !== "object") throw new Error("网易云返回了无效的心动推荐歌曲");
      if (item.songInfo == null) continue;
      const id = idOf(item.songInfo.id);
      nextCursor = id;
      if (!seen.has(id)) { seen.add(id); songs.push(item.songInfo); }
    }
    if (songs.length) {
      const ids = songs.map(song => idOf(song.id));
      const tracks = (await songDetails(ids, songs, { session: activeSession, keepSession: true })).map(toTrack);
      checkHeartAccount(activeSession, generation);
      heartState = { ...state, last: nextCursor, seen: [...seen].slice(-200) };
      return tracks;
    }
    // No new tracks need resolving; retain the service's cursor so the next
    // invocation does not restart at the original repeated batch.
    heartState = { ...state, last: nextCursor };
    if (nextCursor === cursor) break;
    cursor = nextCursor;
  }
  throw fail("unavailable", "网易云暂未返回新的心动推荐，请稍后重试");
}

async function heartNext() {
  const activeSession = currentSession();
  const generation = epoch;
  if (pendingHeart?.session === activeSession && pendingHeart.generation === generation) {
    return pendingHeart.promise;
  }
  const pending = { session: activeSession, generation, promise: loadHeart(activeSession, generation) };
  pendingHeart = pending;
  try { return await pending.promise; }
  finally { if (pendingHeart === pending) pendingHeart = null; }
}

export async function stationNext({ id }) {
  if (id === "HEART") return heartNext();
  const scene = SCENE_STATIONS.find(item => item.id === id);
  if (!scene && !["DEFAULT", "FAMILIAR", "EXPLORE"].includes(id)) throw fail("unsupported", "没有这个漫游模式");
  await requireAccount();
  const payload = scene
    ? { mode: "SCENE_RCMD", subMode: scene.subMode, limit: 3 }
    : { mode: id, limit: 3 };
  const data = await eapi("/api/v1/radio/get", payload);
  const songs = data.data || [];
  if (songs.length === 0) {
    let personalizationDisabled = false;
    try {
      const preferences = await request("/api/user/setting", {}, { keepSession: true });
      personalizationDisabled = preferences.setting?.personalServiceSetting === 2;
    } catch (error) {
      // A diagnostic lookup must not turn a transient empty batch into a new
      // failure, but an expired session still needs the normal sign-in flow.
      if (error.code === "signIn") throw error;
    }
    if (personalizationDisabled) {
      throw fail("unavailable", "网易云的「个性化服务」已关闭。请在官方 App 的「设置 → 消息和隐私 → 个性化服务」中开启后重试。");
    }
  }
  return (await songDetails(songs.map(song => song.id), songs)).map(toTrack);
}
