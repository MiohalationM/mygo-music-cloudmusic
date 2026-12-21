import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

let sequence = 0;
const response = (body, cookies = []) => ({
  ok: true, status: 200, json: async () => body, headers: { getSetCookie: () => cookies },
});

async function setup(handler, savedSession, settings = {}) {
  const storage = new Map(savedSession ? [["session", structuredClone(savedSession)]] : []);
  const prompts = [];
  const storageReads = [];
  const settingValues = { ...settings };
  globalThis.host = {
    storage: { get: (k) => { storageReads.push(k); return storage.get(k); }, set: (k, v) => storage.set(k, structuredClone(v)), remove: (k) => storage.delete(k) },
    setting: (key) => settingValues[key] ?? "",
    crypto: {
      md5: (text) => createHash("md5").update(text).digest("hex"),
      aesEcbEncrypt: (key, text) => {
        const c = createCipheriv("aes-128-ecb", key, null);
        return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex");
      },
    },
    signInPrompt: (prompt) => prompts.push(prompt),
  };
  globalThis.fetch = handler;
  const plugin = await import(`./index.js?test=${++sequence}`);
  return { plugin, storage, prompts, storageReads, settings: settingValues };
}

function decode(body) {
  const encrypted = new URLSearchParams(body).get("params");
  const c = createDecipheriv("aes-128-ecb", "e82ckenh8dichen8", null);
  const text = Buffer.concat([c.update(Buffer.from(encrypted, "hex")), c.final()]).toString();
  const [path, json, digest] = text.split("-36cd479b6b5-");
  assert.equal(digest, createHash("md5").update(`nobody${path}use${json}md5forencrypt`).digest("hex"));
  return { path, data: JSON.parse(json) };
}

const song = (id) => ({ id, name: `Song ${id}`, ar: [{ id: 5, name: "Artist" }], al: { id: 6, name: "Album" }, dt: 180000, fee: 1 });

// Each public search mapping must expose a template, not the full original or
// a fixed small picture that would also be used in Now Playing.
test("search provides sized artwork for tracks, albums, artists, playlists and shows", async () => {
  const picture = "http://p1.music.126.net/fixture.jpg";
  const track = { ...song(1), al: { id: 6, picUrl: picture }, ar: [{ id: 5, img1v1Url: picture }] };
  for (const [kind, key, item] of [
    ["tracks", "songs", track], ["albums", "albums", { id: 6, picUrl: picture }],
    ["artists", "artists", { id: 5, img1v1Url: picture }],
    ["playlists", "playlists", { id: 9, coverImgUrl: picture }],
    ["shows", "djRadios", { id: 8, picUrl: picture }],
  ]) {
    const { plugin } = await setup(async (url) => url.includes("cloudsearch")
      ? response({ code: 200, result: { [key]: [item] } })
      : response({ code: 200, songs: [track], privileges: [] }));
    const record = (await plugin.search({ query: "fixture", kind }))[kind][0];
    const images = kind === "tracks" ? [record.album.imageUrl, record.artists[0].imageUrl] : [record.imageUrl];
    for (const image of images) {
      const url = new URL(image);
      assert.equal(url.protocol, "https:", kind);
      assert.equal(url.searchParams.get("param"), "{size}y{size}", kind);
    }
  }
});

// Only the image CDN understands param; existing query values, fragments and
// non-CDN URLs must survive without redirecting their requests to another host.
test("artwork templates preserve query values and leave other URLs alone", async () => {
  const source = "https://p12.music.126.net/cover.jpg?quality=90&param=200y200&version=v2&param=800y800&label=a%20b&token=a%2Fb#cover";
  const unchanged = [
    "https://images.example/cover.jpg?param=200y200",
    "https://p1.music.126.net.example/cover.jpg",
    "https://m1.music.126.net/cover.jpg",
    "https://p1.music.126.net:8443/cover.jpg",
    "https://user:password@p1.music.126.net/cover.jpg",
    "file:///tmp/cover.jpg", "data:image/png;base64,fixture", "not a URL",
  ];
  const { plugin } = await setup(async () => response({ code: 200, result: {
    albums: [source, ...unchanged, "http://images.example/cover.jpg", "", null].map((picUrl, id) => ({ id, picUrl })),
  } }));
  const albums = (await plugin.search({ query: "fixture", kind: "albums" })).albums;
  const url = new URL(albums[0].imageUrl);
  assert.deepEqual(url.searchParams.getAll("param"), ["{size}y{size}"]);
  assert.equal(url.searchParams.get("quality"), "90");
  assert.equal(url.searchParams.get("version"), "v2");
  assert.equal(url.searchParams.get("label"), "a b");
  assert.equal(url.searchParams.get("token"), "a/b");
  assert.equal(url.hash, "#cover");
  assert.deepEqual(albums.slice(1, 1 + unchanged.length).map(album => album.imageUrl), unchanged);
  assert.deepEqual(albums.slice(-3).map(album => album.imageUrl), ["https://images.example/cover.jpg", "", ""]);
});

// Podcast episodes can have their own cover or fall back to their show; both
// routes need the same size contract as albums and playlist artwork.
test("podcast covers and episode fallbacks use sized artwork", async () => {
  const showPicture = "https://p2.music.126.net/show.jpg";
  const episodePicture = "https://p3.music.126.net/episode.jpg";
  const { plugin } = await setup(async (url) => url.includes("djradio/v2/get")
    ? response({ code: 200, data: { id: 8, picUrl: showPicture } })
    : response({ code: 200, programs: [
      { id: 1, coverUrl: episodePicture, mainSong: { id: 11 } },
      { id: 2, mainSong: { id: 12 } },
    ] }));
  const page = await plugin.show({ id: "8" });
  const covers = [page.show.imageUrl, ...page.episodes.map(episode => episode.album.imageUrl)];
  assert.deepEqual(covers.map(cover => new URL(cover).pathname), ["/show.jpg", "/episode.jpg", "/show.jpg"]);
  assert.ok(covers.every(cover => new URL(cover).searchParams.get("param") === "{size}y{size}"));
});

// Account and comment avatars pass through the host's image loader too.
test("account and comment avatars use the same artwork size contract", async () => {
  const picture = "https://p4.music.126.net/avatar.jpg";
  const { plugin } = await setup(async (url) => url.includes("account/get")
    ? response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: picture } })
    : response({ code: 200, comments: [{ commentId: 9, user: { nickname: "Fixture", avatarUrl: picture } }] }),
  { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const account = await plugin.account();
  const page = await plugin.comments({ trackId: "1" });
  assert.equal(new URL(account.imageUrl).searchParams.get("param"), "{size}y{size}");
  assert.equal(new URL(page.comments[0].avatarUrl).searchParams.get("param"), "{size}y{size}");
});

// MyGo 0.1.6 holds its mutex while importing: top-level storage calls deadlock.
test("module initialization defers host storage until an action", async () => {
  const { plugin, storageReads } = await setup(async () => response({ code: 200 }));
  assert.deepEqual(storageReads, []);
  assert.equal(await plugin.account(), null);
  assert.deepEqual(storageReads, ["session"]);
});

// Details may return IDs in another order and correct search's stale privileges.
test("search preserves order, pages, and uses the account's detail privileges", async () => {
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("cloudsearch")) {
      assert.equal(new URL(url).searchParams.get("offset"), "30");
      return response({ code: 200, result: { songs: [song(1), song(2)], songCount: 90 } });
    }
    const { path, data } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    assert.deepEqual(JSON.parse(data.c), [{ id: 1 }, { id: 2 }]);
    return response({ code: 200, songs: [song(2), song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 0 }] });
  });
  const result = await plugin.search({ query: "song", offset: 30 });
  assert.deepEqual(result.tracks.map((t) => [t.id, t.unavailable]), [["1", false], ["2", true]]);
  assert.equal(result.more, true);
});

// A playlist can contain only a preview of the actual track list.
test("playlist resolves trackIds beyond the preview and retains their order", async () => {
  const { plugin } = await setup(async (url) => url.includes("playlist/detail")
    ? response({ code: 200, playlist: { id: 9, name: "List", trackCount: 3, tracks: [song(3)], trackIds: [{ id: 3 }, { id: 2 }, { id: 1 }] } })
    : response({ code: 200, songs: [song(1), song(2), song(3)], privileges: [] }));
  assert.deepEqual((await plugin.playlist({ id: "9" })).tracks.map((t) => t.id), ["3", "2", "1"]);
});

// Previews and missing authorization must not be represented as full playback.
test("stream rejects previews, unavailable tracks and unexpected download hosts", async () => {
  for (const audio of [
    { id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } },
    { id: 1, url: null, code: 404 },
    { id: 1, url: "https://unexpected.example/song.mp3" },
  ]) {
    const { plugin } = await setup(async () => response({ code: 200, data: [audio] }));
    await assert.rejects(plugin.stream({ id: "1" }), { code: "unavailable" });
  }
});

// Host quality names differ from NetEase's; CDN requests must never get cookies.
test("stream maps quality and keeps the session away from the CDN", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    assert.equal(data.level, "exhigh");
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    return response({ code: 200, data: [{ id: 1, code: 200, url: "http://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123", type: "mp3", level: "exhigh", size: 100, freeTrialInfo: null }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123");
  assert.equal(audio.quality, "high");
  assert.equal(audio.headers.Cookie, undefined);
});

// A late account response after sign-out must not resurrect persisted credentials.
test("sign-out wins over an in-flight account request", async () => {
  let finish;
  const { plugin, storage } = await setup(() => new Promise((resolve) => { finish = resolve; }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  const pending = plugin.account();
  plugin.signOut();
  finish(response({ code: 200, profile: { userId: 8, nickname: "Fixture" } }));
  await assert.rejects(pending);
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// A QR confirmation persists only accepted session cookies, not response metadata.
test("QR sign-in stores an approved session, restores it, then removes it on sign-out", async () => {
  const { plugin, storage, prompts } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) return response({ code: 803 }, [
      "MUSIC_U=synthetic-session; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Path=/; HttpOnly",
      "__csrf=synthetic-csrf; Path=/", "unrelated=ignored; Path=/",
    ]);
    assert.equal(init.headers.Cookie, "MUSIC_U=synthetic-session; __csrf=synthetic-csrf");
    return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
  });
  assert.equal((await plugin.signIn()).id, "8");
  assert.equal(prompts.some((p) => !!p.qr), true);
  assert.deepEqual(Object.keys(storage.get("session").cookies).sort(), ["MUSIC_U", "__csrf"]);
  assert.equal((await plugin.account()).name, "Fixture");
  plugin.signOut();
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// Expired credentials must lead to a sign-in prompt instead of endless retries.
test("expired session is cleared; guest private actions require sign-in", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 301 }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
  await assert.rejects(plugin.like({ id: "1", on: true }), { code: "signIn" });
  await assert.rejects(plugin.liked({ offset: 0 }), { code: "signIn" });
  assert.deepEqual(await plugin.playlists(), []);
});

// Missing details must still consume a slot in the host's offset-based pages.
test("search and liked keep missing IDs across partial and empty detail pages", async () => {
  const all = Array.from({ length: 60 }, (_, i) => i + 1);
  for (const kind of ["search", "liked"]) {
    for (const missingAll of [false, true]) {
      const offsets = [];
      const { plugin } = await setup(async (url, init) => {
        if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
        if (url.includes("cloudsearch")) {
          const offset = Number(new URL(url).searchParams.get("offset"));
          offsets.push(offset);
          return response({ code: 200, result: { songs: all.slice(offset, offset + 30).map(song), songCount: 60 } });
        }
        const { path, data } = decode(init.body);
        if (path === "/api/song/like/get") return response({ code: 200, ids: all });
        assert.equal(path, "/api/v3/song/detail");
        const ids = JSON.parse(data.c).map(x => x.id);
        const present = ids.filter(id => missingAll ? id > 30 : id !== 1);
        return response({ code: 200, songs: present.map(song), privileges: present.map(id => ({ id, st: 0, pl: 320000 })) });
      }, kind === "liked" ? { cookies: { MUSIC_U: "synthetic-session" }, profile: null } : undefined);
      const page = offset => kind === "search" ? plugin.search({ query: "song", offset }) : plugin.liked({ offset });
      const first = await page(0);
      assert.equal(first.tracks.length, 30);
      assert.equal(first.more, true);
      assert.equal(first.tracks[0].id, "1");
      assert.equal(first.tracks[0].unavailable, true);
      if (kind === "search") assert.equal(first.tracks[0].name, "Song 1");
      if (missingAll) assert.ok(first.tracks.every(track => track.unavailable));
      const second = await page(first.tracks.length);
      assert.equal(second.more, false);
      assert.deepEqual([...first.tracks, ...second.tracks].map(track => track.id), all.map(String));
      if (kind === "search") assert.deepEqual(offsets, [0, 30]);
    }
  }
});

// A successful response can revoke a session through Set-Cookie, not only code 301.
test("server cookie deletion clears persisted state and cannot return after reload", async () => {
  for (const cookie of [
    "MUSIC_U=deleted; Max-Age=0; Path=/",
    "MUSIC_U=deleted; Max-Age=-1; Path=/",
    "MUSIC_U=; Path=/",
    "MUSIC_U=deleted; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]) {
    const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }, [cookie]), {
      cookies: { MUSIC_U: "synthetic-old-session" }, profile: { id: "8", name: "Fixture" },
    });
    await assert.rejects(plugin.home(), { code: "signIn" });
    assert.equal(storage.has("session"), false);
    assert.equal(await plugin.account(), null);
    const restored = await setup(async (_url, init) => {
      assert.equal(init.headers.Cookie, undefined);
      return response({ code: 200, result: [] });
    }, storage.get("session"));
    await restored.plugin.home();
    assert.equal(await restored.plugin.account(), null);
  }
});

// A positive Max-Age overrides Expires and must persist the replacement cookie.
test("normal cookie renewal remains persisted", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }, [
    "MUSIC_U=synthetic-renewed; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]), { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
  await plugin.home();
  assert.equal(storage.get("session").cookies.MUSIC_U, "synthetic-renewed");
});

// Concurrent requests share a single retry, using the same identity and quality.
test("stream recovers from one 460 without duplicating concurrent requests", async () => {
  for (const code of [460, -460]) {
    const requests = [];
    const { plugin } = await setup(async (_url, init) => {
      requests.push(decode(init.body).data);
      if (requests.length === 1) return response({ code });
      return response({ code: 200, data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", freeTrialInfo: null }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    const [a, b] = await Promise.all([plugin.stream({ id: "1" }), plugin.stream({ id: "1" })]);
    assert.deepEqual(a, b);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].header.deviceId, requests[1].header.deviceId);
    assert.equal(requests[0].header.MUSIC_U, requests[1].header.MUSIC_U);
    assert.equal(requests[0].level, requests[1].level);
  }
});

// Persistent rejection stops after two attempts, and the failed promise isn't cached.
test("stream bounds persistent 460 retries and releases the in-flight entry", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => {
    calls++;
    if (calls <= 2) return response({ code: -460 });
    return response({ code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: null }] });
  });
  await assert.rejects(plugin.stream({ id: "1" }), { neteaseCode: -460 });
  assert.equal(calls, 2);
  assert.equal((await plugin.stream({ id: "1" })).type, "mp3");
  assert.equal(calls, 3);
});

// Signing out during backoff must prevent the retry from using another session.
test("sign-out cancels a scheduled playback retry", async (t) => {
  const timer = globalThis.setTimeout;
  let wake;
  let scheduled;
  const queued = new Promise(resolve => { scheduled = resolve; });
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 1000) { wake = fn; scheduled(); return 0; }
    return timer(fn, ms, ...args);
  });
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: -460 }); });
  const playing = plugin.stream({ id: "1" });
  await queued;
  plugin.signOut();
  wake();
  await assert.rejects(playing, /账号状态已改变/);
  assert.equal(calls, 1);
});

// The retry must not turn permission errors or previews into playback successes.
test("stream does not retry expired authentication or trial audio", async () => {
  for (const body of [
    { code: 301 },
    { code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } }] },
  ]) {
    let calls = 0;
    const { plugin } = await setup(async () => { calls++; return response(body); });
    await assert.rejects(plugin.stream({ id: "1" }));
    assert.equal(calls, 1);
  }
});

// Personal recommendations require a real session before making their requests.
test("guests can discover entries but private recommendations ask for sign-in", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: 200, result: [] }); });
  const home = await plugin.home();
  assert.ok(home.sections.some(section => section.links?.some(link => link.page === "daily")));
  const stations = await plugin.stations();
  assert.equal(stations.length, 10);
  assert.ok(stations.some(station => station.id === "HEART"));
  assert.ok(stations.some(station => station.id === "SCENE:FOCUS"));
  assert.ok(stations.every(station => station.description.includes("个性化服务")));
  for (const page of ["daily", "radar", "recommendations"]) await assert.rejects(plugin.browse({ page }), { code: "signIn" });
  await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
  assert.equal(calls, 1);
});

// Daily songs and each FM mode use their own endpoint and account-aware details.
test("daily, radar, personalized playlists and continuous FM map to host capabilities", async () => {
  const modes = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("playlist/detail")) {
      assert.equal(new URL(url).searchParams.get("id"), "3136952023");
      assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
      return response({ code: 200, playlist: { id: 3136952023, name: "Fixture Radar", trackCount: 2, trackIds: [{ id: 2 }, { id: 1 }] } });
    }
    if (url.includes("recommend/songs")) return response({ code: 200, data: { dailySongs: [song(2), song(1)] } });
    if (url.includes("recommend/resource")) return response({ code: 200, recommend: [{ id: 9, name: "Fixture Radar", trackCount: 2 }] });
    const { path, data } = decode(init.body);
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    if (path === "/api/v1/radio/get") {
      modes.push(data.mode);
      assert.equal(data.limit, 3);
      return response({ code: 200, data: [song(2), song(1)] });
    }
    assert.equal(path, "/api/v3/song/detail");
    return response({ code: 200, songs: [song(1), song(2)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 320000 }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const daily = await plugin.browse({ page: "daily" });
  assert.deepEqual(daily.sections[0].tracks.map(track => track.id), ["2", "1"]);
  assert.ok(daily.sections[0].tracks.every(track => !track.unavailable));
  const radar = await plugin.browse({ page: "radar" });
  assert.deepEqual(radar.sections[0].tracks.map(track => track.id), ["2", "1"]);
  const lists = await plugin.browse({ page: "recommendations" });
  assert.equal(lists.sections[0].playlists[0].id, "9");
  for (const id of ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]) {
    assert.deepEqual((await plugin.stationNext({ id })).map(track => track.id), ["2", "1"]);
  }
  assert.deepEqual(modes, ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]);
  await assert.rejects(plugin.stationNext({ id: "unknown" }), { code: "unsupported" });
});

test("disabled personalization explains an empty radio batch and permits recovery", async () => {
  for (const mode of ["DEFAULT", "FAMILIAR", "EXPLORE"]) {
    let radioCalls = 0;
    let detailCalls = 0;
    let settingsCalls = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) {
        settingsCalls++;
        assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
        return response({ code: 200, setting: { personalServiceSetting: 2 } });
      }
      const { path, data } = decode(init.body);
      if (path === "/api/v1/radio/get") {
        assert.equal(data.mode, mode);
        radioCalls++;
        return response({ code: 200, data: radioCalls === 1 ? [] : [song(1)] });
      }
      assert.equal(path, "/api/v3/song/detail");
      detailCalls++;
      return response({ code: 200, songs: [song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: mode }), error => {
      assert.equal(error.code, "unavailable");
      assert.match(error.message, /个性化服务/);
      return true;
    });
    assert.equal(radioCalls, 1);
    assert.equal(detailCalls, 0);
    assert.equal(settingsCalls, 1);
    assert.notEqual(await plugin.account(), null);
    assert.deepEqual((await plugin.stationNext({ id: mode })).map(track => track.id), ["1"]);
    assert.equal(radioCalls, 2);
    assert.equal(detailCalls, 1);
    assert.equal(settingsCalls, 1);
  }
});

test("other empty radio batches remain retryable when the setting is enabled or unknown", async () => {
  for (const preferences of [
    { code: 200, setting: { personalServiceSetting: 0 } },
    { code: 200, setting: {} },
    { code: 500 },
  ]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response(preferences);
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response({ code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.stationNext({ id: "DEFAULT" }), []);
    assert.notEqual(await plugin.account(), null);
  }
});

test("radio and diagnostic authentication failures keep their sign-in error", async () => {
  for (const failingEndpoint of ["radio", "settings"]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response({ code: 301 });
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response(failingEndpoint === "radio" ? { code: 301 } : { code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
    assert.equal(await plugin.account(), null);
  }
});

// The host must recognize NetEase's built-in liked playlist without losing ownership.
test("fixed playlist mapping preserves ownership across lists and detail", async () => {
  const fixtures = [
    { id: 21, specialType: 5, creator: { userId: 7 }, expectedFixed: true, expectedMine: true },
    { id: 22, specialType: "5", creator: { userId: 8 }, subscribed: true, expectedFixed: true, expectedMine: false },
    { id: 23, specialType: 0, creator: { userId: 7 }, expectedFixed: false, expectedMine: true },
    { id: 24, creator: { userId: 8 }, subscribed: true, expectedFixed: false, expectedMine: false },
  ];
  const { plugin } = await setup(async (url) => {
    if (url.includes("nuser/account/get")) return response({ code: 200, profile: { userId: 7, nickname: "Fixture" } });
    if (url.includes("user/playlist")) return response({ code: 200, playlist: fixtures, more: false });
    if (url.includes("playlist/detail")) {
      const id = Number(new URL(url).searchParams.get("id"));
      return response({ code: 200, playlist: { ...fixtures.find(p => p.id === id), trackIds: [] } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: { id: "7", name: "Fixture" } });
  const lists = await plugin.playlists();
  assert.equal(lists.length, fixtures.length);
  for (const [i, source] of fixtures.entries()) {
    for (const mapped of [lists[i], await plugin.playlist({ id: String(source.id) })]) {
      assert.equal(mapped.fixed, source.expectedFixed, `fixed for ${source.id}`);
      assert.equal(mapped.mine, source.expectedMine, `mine for ${source.id}`);
      assert.equal(mapped.saved, !!source.subscribed, `saved for ${source.id}`);
    }
  }
});

// Word-timed lyrics come only from the desktop endpoint, and only signed in.
test("lyrics return word-timed lines for a signed-in listener without touching the web endpoint", async () => {
  let sawWeb = false;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, "synthetic-session");
      return response({
        code: 200,
        lrc: { lyric: "[00:01.00]hello world" },
        tlyric: { lyric: "[00:01.00]你好世界" },
        yrc: { lyric: "[1000,3000](1000,500,0)he(1500,500,0)llo(2000,1000,0) world" },
        ytlrc: { lyric: "[00:01.000]你好，世界" },
      });
    }
    sawWeb = true;
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(sawWeb, false);
  const [line] = result.lines;
  assert.equal(line.start, 1000);
  assert.equal(line.end, 4000);
  assert.equal(line.text, "hello world");
  assert.equal(line.translation, "你好，世界");
  assert.deepEqual(line.words.map((word) => [word.start, word.end, word.text]), [
    [1000, 1500, "he"], [1500, 2000, "llo"], [2000, 3000, " world"],
  ]);
});

// No yrc in the answer, plain LRC stands, still without the web round trip.
test("lyrics fall back to the desktop endpoint's plain LRC when it has no yrc", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { path } = decode(init.body);
    assert.equal(path, "/api/song/lyric/v1");
    return response({ code: 200, lrc: { lyric: "[00:01.00]plain" }, tlyric: { lyric: "[00:01.00]纯文本" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lines, undefined);
  assert.equal(result.lrc, "[00:01.00]plain");
  assert.equal(result.translation, "[00:01.00]纯文本");
});

// Signed out, the web endpoint answers and the desktop one stays fallback.
test("lyrics ask the web endpoint first when signed out, then the desktop endpoint if empty", async () => {
  const web = { lrc: { lyric: "[00:01.00]web line" }, tlyric: { lyric: "[00:01.00]网页歌词" } };
  const { plugin } = await setup(async (url) => {
    assert.ok(!url.includes("/eapi/"));
    return response({ code: 200, ...web });
  });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lrc, "[00:01.00]web line");
  assert.equal(result.translation, "[00:01.00]网页歌词");

  const { plugin: fallback } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, undefined);
      return response({ code: 200, lrc: { lyric: "[00:02.00]desktop line" }, tlyric: { lyric: "[00:02.00]桌面歌词" } });
    }
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  });
  const empty = await fallback.lyrics({ id: "1" });
  assert.equal(empty.lrc, "[00:02.00]desktop line");
});

// A desktop service failure must not hide usable web lyrics.
test("lyrics regression: desktop non-auth failure falls back to web", async () => {
  for (const failure of ["network", "business"]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      calls.push(url.includes("/eapi/") ? "desktop" : "web");
      if (url.includes("/eapi/")) {
        if (failure === "network") throw new Error("synthetic transport failure");
        return response({ code: 500 });
      }
      return response({ code: 200, lrc: { lyric: "[00:01.00]web original" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.lyrics({ id: "1" }), { lrc: "[00:01.00]web original", translation: "[00:01.00]网页翻译" });
    assert.deepEqual(calls, ["desktop", "web"]);
  }
});

// Web translation can be present even when only desktop has original lyrics.
test("lyrics regression: preserves web translation with desktop original", async () => {
  for (const yrc of [undefined, { lyric: "[1000,1000](1000,1000,0)original" }]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      const desktop = url.includes("/eapi/");
      calls.push(desktop ? "desktop" : "web");
      return response(desktop
        ? { code: 200, lrc: { lyric: "[00:01.00]original" }, yrc }
        : { code: 200, lrc: { lyric: "" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    });
    const answer = await plugin.lyrics({ id: "1" });
    assert.equal(answer.lrc, "[00:01.00]original");
    assert.equal(answer.translation, "[00:01.00]网页翻译");
    if (yrc) assert.equal(answer.lines[0].translation, "网页翻译");
    assert.deepEqual(calls, ["web", "desktop"]);
  }
});

test("lyrics fallback never hides expired authentication or retries failed desktop", async () => {
  for (const code of [301, 500]) {
    let calls = 0;
    const { plugin } = await setup(async (url) => {
      calls++;
      return response(url.includes("/eapi/") ? { code } : { code: 200, lrc: { lyric: "" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    await assert.rejects(plugin.lyrics({ id: "1" }), code === 301 ? { code: "signIn" } : /500/);
    assert.equal(calls, code === 301 ? 1 : 2);
  }
});

// One overlapping page must not discard later subscriptions; repeated nonprogress stays bounded.
test("podcast pagination advances past one duplicate page but rejects a stalled feed", async () => {
  for (const stalled of [false, true]) {
    const offsets = [];
    const { plugin } = await setup(async (url) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      offsets.push(Number(new URL(url).searchParams.get('offset')));
      const i = offsets.length - 1;
      return response({ code: 200, djRadios: [{ id: !stalled && i === 2 ? 2 : 1 }], hasMore: stalled || i < 2 });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    if (stalled) {
      await assert.rejects(plugin.shows(), /完整的播客订阅列表/);
      assert.deepEqual(offsets, [0, 1, 2, 0]);
    } else {
      assert.deepEqual((await plugin.shows()).map(x => x.id), ['1', '2']);
      assert.deepEqual(offsets, [0, 1, 2]);
    }
  }
});

// A response started before a successful like/unlike must not restore the old cache.
test("late liked-list reads cannot overwrite a successful like or unlike", async () => {
  for (const on of [true, false]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    let reads = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      const { path } = decode(init.body);
      if (path === '/api/radio/like') return response({ code: 200 });
      assert.equal(path, '/api/song/like/get');
      reads++;
      if (reads === 1) {
        started();
        return new Promise(resolve => { release = () => resolve(response({ code: 200, ids: on ? [] : [1] })); });
      }
      return response({ code: 200, ids: on ? [1] : [] });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    const pending = plugin.isLiked({ ids: ['1'] });
    await ready;
    await plugin.like({ id: '1', on });
    release();
    await assert.rejects(pending, /喜欢状态已更新/);
    assert.deepEqual(await plugin.isLiked({ ids: ['1'] }), { '1': on });
    assert.equal(reads, 2);
  }
});

test("cloud pages preserve private tracks without public detail lookup", async () => {
  const offsets = [];
  const { plugin } = await setup(async (url) => {
    if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
    assert.ok(url.includes('/api/v1/cloud/get'));
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,data:[{songId:101+offset,songName:'Private',simpleSong:{id:101+offset,fee:1,ar:[],al:{}}}],hasMore:offset===0});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  const first=await plugin.browse({page:'cloud:0'});
  assert.equal(first.sections[0].tracks[0].id,'101');
  assert.equal(first.sections[0].tracks[0].unavailable,false);
  assert.equal(first.sections[0].morePage,'cloud:1');
  assert.equal((await plugin.browse({page:'cloud:1'})).sections[0].morePage,'');
  assert.deepEqual(offsets,[0,1]);
});

test("weekly and all-time records use distinct server types and retain rank order", async () => {
  const types=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('account/get'))return response({code:200,profile:{userId:8,nickname:'Fixture'}});
    const type=Number(new URL(url).searchParams.get('type'));types.push(type);
    return response({code:200,[type===1?'weekData':'allData']:[{song:song(2)},{song:song(1)}]});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  for(const page of ['record:week','record:all'])assert.deepEqual((await plugin.browse({page})).sections[0].tracks.map(t=>t.id),['2','1']);
  assert.deepEqual(types,[1,0]);
});

test("hot comments and chronological pagination never skip or duplicate comments", async () => {
  const item=id=>({commentId:id,content:`C${id}`,likedCount:id,user:{}});
  const offsets=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('/hotcomments/'))return response({code:200,hotComments:Array.from({length:20},(_,i)=>item(i+1))});
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,comments:Array.from({length:Math.min(30,65-offset)},(_,i)=>item(offset+i+1)),total:65,more:offset+30<65});
  });
  const a=await plugin.comments({trackId:'1'});
  const [b,again]=await Promise.all([plugin.comments({trackId:'1',offset:30}),plugin.comments({trackId:'1',offset:30})]);
  const c=await plugin.comments({trackId:'1',offset:60});
  assert.deepEqual(a.comments.slice(0,20).map(x=>x.id),Array.from({length:20},(_,i)=>String(20-i)));
  assert.deepEqual(b.comments,again.comments);
  const ids=[...a.comments,...b.comments,...c.comments].map(x=>x.id);
  assert.equal(ids.length,65);assert.equal(new Set(ids).size,65);
  assert.deepEqual(offsets,[0,30,60]);assert.equal(c.more,false);
});

test("stream accepts supported AAC containers but still rejects trials", async () => {
  for(const type of ['m4a','mp4','aac']){
    const {plugin}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:null}]}));
    assert.equal((await plugin.stream({id:'1'})).type,type);
    const {plugin:trial}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:{start:0,end:30}}]}));
    await assert.rejects(trial.stream({id:'1'}),{code:'unavailable'});
  }
});

test("cloud and records require login and reject missing list payloads", async()=>{
 const {plugin:guest}=await setup(async()=>{throw Error('unexpected guest request');});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(guest.browse({page}),{code:'signIn'});
 const {plugin}=await setup(async url=>response(url.includes('account/get')?{code:200,profile:{userId:8,nickname:'Fixture'}}:{code:200}),{cookies:{MUSIC_U:'synthetic-session'},profile:null});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(plugin.browse({page}),/未返回有效/);
});

// A non-JSON server response is different from failure to connect; neither may expose its contents.
test("request diagnostics distinguish unreadable responses from network errors without leaking data", async()=>{
 const secret='synthetic-private-response';
 const {plugin}=await setup(async()=>({ok:true,status:200,json:async()=>{throw new SyntaxError(secret);},headers:{getSetCookie:()=>[]}}));
 await assert.rejects(plugin.search({query:'fixture'}),e=>e.message.includes('响应无法解析')&&!e.message.includes(secret)&&!e.message.includes('代理'));
 const {plugin:network}=await setup(async()=>{throw new Error(secret);});
 await assert.rejects(network.search({query:'fixture'}),e=>e.message.includes('网络')&&!e.message.includes(secret));
 const {plugin:http}=await setup(async()=>({ok:false,status:503}));
 await assert.rejects(http.search({query:'fixture'}),/HTTP 503/);
});

// The final retry must retain the exact refusal code for safe diagnostics.
test("persistent 460 diagnostics retain the sign of the service code", async()=>{
 const {plugin}=await setup(async()=>response({code:-460}));
 await assert.rejects(plugin.stream({id:'1'}),e=>e.neteaseCode===-460&&e.message.startsWith('[-460]'));
});

test("comment retry keeps its server cursor and a repeated page is bounded", async()=>{
 const item=id=>({commentId:id,content:`C${id}`,user:{}});
 let failed=false;const offsets=[];
 const {plugin}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
  if(offset===30&&!failed){failed=true;throw Error('synthetic transport failure');}
  return response({code:200,comments:Array.from({length:30},(_,i)=>item(offset+i+1)),total:60,more:offset===0});
 });
 const first=await plugin.comments({trackId:'1'});
 await assert.rejects(plugin.comments({trackId:'1',offset:30}));
 const second=await plugin.comments({trackId:'1',offset:30});
 assert.equal(new Set([...first.comments,...second.comments].map(c=>c.id)).size,60);
 assert.deepEqual(offsets,[0,30,30]);
 let calls=0;
 const {plugin:stalled}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  calls++;return response({code:200,comments:[item(1)],total:100,more:true});
 });
 await assert.rejects(stalled.comments({trackId:'1'}),/完整的评论列表/);
 assert.equal(calls,3);
});

// Requests started while a QR login is pending still belong to the old account.
test("QR account switch rejects old likes and playlists still in flight", async () => {
  for (const kind of ["likes", "playlists"]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
      if (url.includes("qrcode/client/login")) return response({ code: 803 }, ["MUSIC_U=synthetic-new; Path=/"]);
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: init.headers.Cookie.includes("synthetic-new") ? 9 : 8, nickname: "Fixture" } });
      started();
      await gate;
      return response(kind === "likes" ? { code: 200, ids: [1] } : { code: 200, playlist: [{ id: 1, name: "Old account" }], more: false });
    }, { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
    await plugin.account();
    const login = plugin.signIn();
    const oldRequest = kind === "likes" ? plugin.isLiked({ ids: ["1"] }) : plugin.playlists();
    await ready;
    assert.equal((await login).id, "9");
    const rejected = assert.rejects(oldRequest, /账号状态已改变/);
    release();
    await rejected;
    assert.equal((await plugin.account()).id, "9");
  }
});

// The live endpoint can accept offset while repeating the same first page.
test("podcast repeated offsets recover only with a complete bounded prefix", async () => {
  for (const capped of [false, true]) {
    const calls=[];
    const all=Array.from({length:250},(_,i)=>({id:i+1,name:`Show ${i+1}`}));
    const {plugin}=await setup(async url=>{
      if(url.includes('account/get'))return response({code:200,profile:{userId:8}});
      const q=new URL(url).searchParams;
      const limit=Number(q.get('limit'));calls.push(limit);
      const items=all.slice(0,capped?100:limit);
      return response({code:200,djRadios:items,hasMore:items.length<all.length});
    },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
    if(capped)await assert.rejects(plugin.shows(),/完整的播客订阅列表/);
    else assert.deepEqual((await plugin.shows()).map(s=>s.id),all.map(s=>String(s.id)));
    assert.ok(calls.length<=8);
    assert.ok(calls.every(limit=>limit<=2000));
  }
});

// The session can change after request() validates it but before its caller resumes.
test("stream completion rejects a sign-out queued while persisting its response", async () => {
  const {plugin,storage}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]}, ["NMTID=renewed; Path=/"]),{cookies:{MUSIC_U:'synthetic'},profile:null});
  const persist=host.storage.set;
  host.storage.set=(key,value)=>{persist(key,value);if(key==='session')queueMicrotask(()=>plugin.signOut());};
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  for(const outcome of await Promise.allSettled(pending)){
    assert.equal(outcome.status,'rejected');
    assert.match(outcome.reason.message,/账号状态已改变/);
  }
  assert.equal(storage.has('session'),false);
});

test("concurrent stream failures are shared and a later request starts fresh", async()=>{
  let calls=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const {plugin}=await setup(async()=>{
    calls++;
    if(calls===1){await gate;throw Error('synthetic transport failure');}
    return response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]});
  });
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  release();
  const outcomes=await Promise.allSettled(pending);
  assert.equal(calls,1);
  assert.ok(outcomes.every(x=>x.status==='rejected'));
  assert.equal(outcomes[0].reason,outcomes[1].reason);
  assert.ok((await plugin.stream({id:'1'})).url);
  assert.equal(calls,2);
});

test("eapi requests pair the desktop User-Agent with the PC payload and host", async () => {
  let seenUrl = "";
  let seenHeaders = {};
  let seenPayload = null;
  const { plugin } = await setup(async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    seenPayload = decode(init.body);
    return response({
      code: 200,
      data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", level: "exhigh" }],
    });
  });
  await plugin.stream({ id: "1" });
  assert.ok(seenUrl.startsWith("https://interfacepc.music.163.com/eapi/"));
  assert.equal(seenPayload.data.header.os, "pc");
  assert.ok(seenHeaders["User-Agent"].includes("Windows NT 10.0"));
  assert.ok(seenHeaders["User-Agent"].includes(`NeteaseMusicDesktop/${seenPayload.data.header.appver}`));
  assert.ok(!seenHeaders["User-Agent"].includes("iPhone"));
});

test("hot comment HTTP 503 degrades to chronological results, unlike HTTP 429", async () => {
  for (const status of [503, 429]) {
    let ordinary = 0;
    const { plugin } = await setup(async (url) => {
      if (url.includes("/hotcomments/")) return { ok: false, status };
      ordinary++;
      return response({ code: 200, comments: [{ commentId: 17, user: { nickname: "Public" } }], total: 1 });
    });
    if (status === 503) {
      const page = await plugin.comments({ trackId: "1" });
      assert.deepEqual(page.comments.map(c => c.id), ["17"]);
      assert.equal(ordinary, 1);
    } else {
      await assert.rejects(plugin.comments({ trackId: "1" }), /HTTP 429/);
      assert.equal(ordinary, 0);
    }
  }
});

test("signed-in home loads hero daily tracks, 6-card featured links without duplicate covers, and capped deduplicated sections", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-20T04:30:00Z"));
  const watermarkCover = "http://p1.music.126.net/radar.jpg?imageView=1&thumbnail=800y800%7Cwatermark&type=1";
  const personalizedItems = Array.from({ length: 14 }, (_, i) => ({
    id: 6725424330 + i,
    name: `精选歌单 ${i + 1}`,
    picUrl: `http://p1.music.126.net/p-${i + 1}.jpg`,
    copywriter: i === 0 ? "最近常听" : "",
  }));
  const makeHomeSong = (id, name, picUrl, pl = 320000) => ({
    resources: [{
      resourceExtInfo: {
        songData: { id, name, artists: [{ id: 1, name: "Artist" }], album: { id: 2, name: "Album", picUrl }, duration: 210000 },
        songPrivilege: { id, st: 0, pl },
      },
    }],
  });
  let seenBatchForm = null;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/api/v3/discovery/recommend/songs")) {
      return response({
        code: 200,
        data: {
          dailySongs: [
            { ...song(100), name: "Daily Hero", al: { id: 100, name: "Hero Album", picUrl: "http://p1.music.126.net/hero.jpg" } },
            { ...song(101), name: "Daily Second", al: { id: 101, name: "Second Album", picUrl: "http://p1.music.126.net/daily2.jpg" } },
          ],
        },
      });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      assert.equal(new URL(url).searchParams.get("id"), "777888");
      return response({
        code: 200,
        playlist: {
          id: 777888,
          name: "Mili 精选",
          description: "专属歌手精选合集",
          coverImgUrl: "http://p1.music.126.net/artist-card.jpg",
          creator: { nickname: "网易云音乐" },
          trackCount: 1,
          trackIds: [{ id: 300 }],
          tracks: [song(300)],
        },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({
        code: 200,
        recommend: [
          { id: 3136952023, name: "私人雷达", picUrl: "http://p1.music.126.net/radar.jpg" },
          ...personalizedItems,
        ],
      });
    }
    if (url.includes("/api/batch")) {
      seenBatchForm = new URLSearchParams(init.body);
      return response({
        code: 200,
        "/api/pc/customize/block/page": {
          code: 200,
          data: {
            blocks: [{
              code: "CUSTOMIZE_PLAYLIST_MGC",
              uiElement: { mainTitle: { title: "测试用户的雷达歌单" } },
              creatives: [
                {
                  uiElement: { mainTitle: { title: "私人雷达" }, images: [{ imageUrl: watermarkCover }] },
                  resources: [{ resourceId: "3136952023" }],
                },
                {
                  uiElement: { mainTitle: { title: "日系私人雷达" }, images: [{ imageUrl: watermarkCover }] },
                  resources: [{ resourceId: "2829896389" }],
                },
              ],
            }],
          },
        },
        "/api/homepage/block/page": {
          code: 200,
          data: {
            blocks: [
              {
                blockCode: "HOMEPAGE_BLOCK_STYLE_RCMD",
                uiElement: { subTitle: { title: "不可错过的精选ACG" } },
                creatives: [
                  makeHomeSong(3457169400, "City Blue", "http://p2.music.126.net/city.jpg", 320000),
                  ...Array.from({ length: 7 }, (_, i) => makeHomeSong(4000 + i, `Style ${i}`, `http://p2.music.126.net/style-${i}.jpg`)),
                ],
              },
              {
                blockCode: "HOMEPAGE_BLOCK_RED_SIMILAR_SONG",
                uiElement: { subTitle: { title: "根据你喜爱的歌曲推荐" } },
                creatives: [
                  makeHomeSong(496902086, "君の銀の庭", "http://p2.music.126.net/sim-0.jpg", 0),
                  ...Array.from({ length: 7 }, (_, i) => makeHomeSong(5000 + i, `Similar ${i}`, `http://p2.music.126.net/sim-${i + 1}.jpg`)),
                ],
              },
            ],
          },
        },
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [
              { moduleType: "daily_song_rec", title: "每日推荐 | 从「少女人形の見た夢」听起", coverUrl: "http://p1.music.126.net/daily.jpg" },
              { moduleType: "radar", title: "今天《道》爱不释耳", coverUrl: watermarkCover },
              { moduleType: "artist_playlist", resourceId: "777888", coverText: "歌手精选", title: "专属 Mili 精选", coverUrl: "http://p1.music.126.net/artist-card.jpg" },
              { moduleType: "user_like", title: "我喜欢的音乐", coverUrl: "http://p1.music.126.net/user-like.jpg" },
              { moduleType: "fm", title: "私人漫游", coverUrl: "http://p1.music.126.net/fm.jpg" },
            ],
          },
        },
        "/api/pc/recent/listen/list": {
          code: 200,
          data: {
            title: "最近常听",
            resources: [
              { resourceId: 246037645, resourceType: "album", title: "夏／狂热", coverUrlList: ["http://p1.music.126.net/album.jpg"] },
              { resourceId: 2953138257, resourceType: "list", title: "红心歌单", tag: "歌单", coverUrlList: ["http://p1.music.126.net/heart.jpg"] },
            ],
          },
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      const ids = JSON.parse(data.c).map(entry => entry.id);
      return response({
        code: 200,
        songs: ids.map(id => id === 100
          ? { ...song(100), name: "Daily Hero", al: { id: 100, name: "Hero Album", picUrl: "http://p1.music.126.net/hero.jpg" } }
          : song(id)),
        privileges: ids.map(id => ({ id, st: 0, pl: 320000 })),
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: { id: "8", name: "Fixture" } });

  const page = await plugin.home();
  assert.ok(seenBatchForm);
  const dailyArg = JSON.parse(seenBatchForm.get("/api/pc/daily/rcmd/block"));
  assert.match(dailyArg.clientTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

  assert.deepEqual(page.sections.map(s => s.title), [
    "每日推荐",
    "精选推荐",
    "推荐歌单",
    "测试用户的雷达歌单",
    "最近常听",
    "最近常听的专辑",
    "不可错过的精选ACG",
    "根据你喜爱的歌曲推荐",
  ]);
  assert.equal(page.sections.some(s => s.title === "私人漫游" || s.title === "我的音乐"), false);

  const hero = page.sections[0];
  assert.equal(hero.title, "每日推荐");
  assert.equal(hero.pageTitle, "每日推荐");
  assert.equal(hero.subtitle, "每日 6:00 更新 · 从「少女人形の見た夢」听起");
  assert.equal(hero.morePage, undefined);
  assert.deepEqual(hero.tracks.map(t => t.id), ["100", "101"]);

  const featured = page.sections[1];
  assert.equal(featured.title, "精选推荐");
  assert.equal(featured.morePage, "daily:categories");
  assert.equal(featured.links.length, 6);
  assert.deepEqual(featured.links.map(l => l.page), [
    "radar",
    "playlist:777888",
    "daily:categories",
    "record:week",
    "record:all",
    "cloud:0",
  ]);
  assert.equal(featured.links[0].subtitle, "今天《道》爱不释耳");
  assert.equal(new URL(featured.links[0].imageUrl).pathname, "/radar.jpg");
  assert.equal(new URL(featured.links[0].imageUrl).searchParams.get("param"), "{size}y{size}");
  assert.equal(new URL(featured.links[0].imageUrl).searchParams.has("imageView"), false);
  assert.equal(new URL(featured.links[0].imageUrl).searchParams.has("watermark"), false);
  assert.equal(featured.links[1].title, "歌手精选");
  assert.equal(featured.links[1].subtitle, "专属 Mili 精选");
  assert.equal(new URL(featured.links[1].imageUrl).pathname, "/artist-card.jpg");

  const rcmd = page.sections[2];
  assert.equal(rcmd.playlists.length, 12);
  assert.equal(rcmd.playlists[0].id, "6725424330");
  assert.equal(rcmd.playlists[0].description, "最近常听");
  assert.equal(rcmd.playlists.some(p => p.id === "3136952023"), false);
  assert.equal(rcmd.morePage, "recommendations");

  const featuredCovers = featured.links.map(l => l.imageUrl);
  assert.equal(new Set(featuredCovers).size, 6);
  assert.equal(featuredCovers.includes(hero.tracks[0].album.imageUrl), false);
  const shownRcmdCovers = new Set(rcmd.playlists.map(p => p.imageUrl));
  assert.ok(featuredCovers.every(cover => !shownRcmdCovers.has(cover)));

  const radar = page.sections[3];
  assert.deepEqual(radar.playlists.map(p => p.id), ["2829896389"]);
  assert.equal(new URL(radar.playlists[0].imageUrl).pathname, "/radar.jpg");
  assert.equal(new URL(radar.playlists[0].imageUrl).searchParams.get("param"), "{size}y{size}");
  assert.equal(new URL(radar.playlists[0].imageUrl).searchParams.has("imageView"), false);

  const recent = page.sections[4];
  assert.deepEqual(recent.playlists.map(p => p.id), ["2953138257"]);

  const style = page.sections[6];
  assert.equal(style.tracks.length, 6);
  assert.deepEqual([style.tracks[0].id, style.tracks[0].unavailable], ["3457169400", false]);

  const similar = page.sections[7];
  assert.equal(similar.tracks.length, 6);
  assert.deepEqual([similar.tracks[0].id, similar.tracks[0].unavailable], ["496902086", true]);

  const artistPlaylist = await plugin.browse({ page: "playlist:777888" });
  assert.equal(artistPlaylist.title, "Mili 精选");
  assert.equal(artistPlaylist.subtitle, "网易云音乐");
  assert.equal(artistPlaylist.description, "专属歌手精选合集");
  assert.equal(new URL(artistPlaylist.imageUrl).pathname, "/artist-card.jpg");
  assert.deepEqual(artistPlaylist.sections[0].tracks.map(t => t.id), ["300"]);
  assert.equal(artistPlaylist.sections[0].empty, "歌单暂无歌曲");
});

test("signed-in home falls back cleanly on transient recommend/daily errors, propagates daily 301, and rejects sign-out mid-flight", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-20T04:30:00Z"));
  const { plugin } = await setup(async (url) => {
    if (url.includes("/api/v3/discovery/recommend/songs")) return { ok: false, status: 500 };
    if (url.includes("/api/v1/discovery/recommend/resource")) return { ok: false, status: 500 };
    if (url.includes("/api/batch")) {
      return response({
        code: 200,
        "/api/homepage/block/page": {
          code: 200,
          data: {
            blocks: [{
              blockCode: "HOMEPAGE_BLOCK_PLAYLIST_RCMD",
              creatives: [{
                uiElement: { mainTitle: { title: "备选个性化歌单" }, image: { imageUrl: "http://p1.music.126.net/fb.jpg" } },
                resources: [{ resourceId: "5239031402" }],
              }],
            }],
          },
        },
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [
              { moduleType: "daily_song_rec", title: "今日日推", coverUrl: "http://p1.music.126.net/d.jpg" },
              { moduleType: "radar", title: "今日雷达", coverUrl: "http://p1.music.126.net/r.jpg" },
              { moduleType: "user_like", title: "红心", coverUrl: "http://p1.music.126.net/extra-1.jpg" },
              { moduleType: "fm", title: "漫游", coverUrl: "http://p1.music.126.net/extra-2.jpg" },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const page = await plugin.home();
  assert.equal(page.sections[0].title, "精选推荐");
  assert.equal(page.sections[0].morePage, "daily:categories");
  assert.equal(page.sections[0].links.length, 6);
  assert.deepEqual(page.sections[0].links.map(l => l.page), [
    "daily",
    "radar",
    "daily:categories",
    "record:week",
    "record:all",
    "cloud:0",
  ]);
  assert.equal(page.sections[0].links[0].subtitle, "每日 6:00 更新 · 今日日推");
  assert.equal(page.sections[0].links[1].subtitle, "今日雷达");
  assert.equal(new URL(page.sections[0].links[2].imageUrl).pathname, "/extra-1.jpg");
  assert.equal(new URL(page.sections[0].links[3].imageUrl).pathname, "/extra-2.jpg");
  const rcmd = page.sections.find(s => s.title === "推荐歌单");
  assert.deepEqual(rcmd.playlists.map(p => p.id), ["5239031402"]);

  const { plugin: noArtist } = await setup(async (url, init) => {
    if (url.includes("/api/v3/discovery/recommend/songs")) {
      return response({ code: 200, data: { dailySongs: [song(1)] } });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) return response({ code: 200, recommend: [] });
    if (url.includes("/api/batch")) return response({ code: 200 });
    if (url.includes("/api/personalized/playlist")) return response({ code: 200, result: [] });
    const { path } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    return response({ code: 200, songs: [song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const noArtistPage = await noArtist.home();
  assert.equal(noArtistPage.sections[0].title, "每日推荐");
  assert.equal(noArtistPage.sections[1].title, "精选推荐");
  assert.equal(noArtistPage.sections[1].morePage, "daily:categories");
  assert.deepEqual(noArtistPage.sections[1].links.map(l => l.page), [
    "radar",
    "daily:categories",
    "record:week",
    "record:all",
    "cloud:0",
    "charts",
  ]);

  const { plugin: expired, storage } = await setup(async (url) => {
    if (url.includes("/api/v3/discovery/recommend/songs")) return response({ code: 301 });
    return response({ code: 200, recommend: [] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  await assert.rejects(expired.home(), { code: "signIn" });
  assert.equal(storage.has("session"), false);

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { plugin: racing } = await setup(async () => {
    await gate;
    return response({ code: 200, recommend: [{ id: 1, name: "Stale" }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const pending = racing.home();
  racing.signOut();
  release();
  await assert.rejects(pending, /账号状态已改变/);
});

test("category daily recommendations require login and map tags to tracks", async () => {
  const { plugin: guest } = await setup(async () => { throw new Error("unexpected guest request"); });
  await assert.rejects(guest.browse({ page: "daily:categories" }), { code: "signIn" });
  await assert.rejects(guest.browse({ page: "daily:tag:10015" }), { code: "signIn" });

  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: {
          categorys: [{ categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10015, tagName: "二次元" }] }],
        },
      });
    }
    if (url.includes("/api/homepage/category/daily/song/list")) {
      assert.equal(new URL(url).searchParams.get("tagId"), "10015");
      return response({
        code: 200,
        data: {
          dailySongs: [song(2), song(1)],
          tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10015, tagName: "二次元" }] },
        },
      });
    }
    const { path } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    return response({ code: 200, songs: [song(1), song(2)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 320000 }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const categories = await plugin.browse({ page: "daily:categories" });
  assert.equal(categories.sections[0].title, "曲风");
  assert.deepEqual(categories.sections[0].links[0], { title: "二次元", page: "daily:tag:10015:1000" });

  const tagPage = await plugin.browse({ page: "daily:tag:10015:1000" });
  assert.equal(tagPage.title, "二次元 · 分类日推");
  assert.deepEqual(tagPage.sections[0].tracks.map(t => t.id), ["2", "1"]);
});

test("comments switch to beforeTime pagination before NetEase's offset 1000 cap and retry safely", async () => {
  const total = 1080;
  const baseTime = 1800000000000;
  const all = Array.from({ length: total }, (_, i) => ({
    commentId: i + 1,
    content: `C${i + 1}`,
    time: baseTime - i * 1000,
    user: { nickname: `U${i + 1}` },
  }));
  let failedOnce = false;
  const calls = [];
  const { plugin } = await setup(async (url) => {
    if (url.includes("/hotcomments/")) return response({ code: 200, hotComments: [] });
    const parsed = new URL(url);
    const offset = Number(parsed.searchParams.get("offset") || 0);
    const beforeTime = Number(parsed.searchParams.get("beforeTime") || 0);
    calls.push({ offset, beforeTime });
    if (beforeTime > 0) {
      if (calls.filter(c => c.beforeTime > 0).length === 2 && !failedOnce) {
        failedOnce = true;
        throw new Error("synthetic transient error");
      }
      // Mirror NetEase: when beforeTime > 0, offset is ignored and items strictly older than beforeTime are returned.
      const older = all.filter(item => item.time < beforeTime);
      const slice = older.slice(0, 30);
      return response({ code: 200, comments: slice, total, more: older.length > 30 });
    }
    // Mirror NetEase: offset-only pagination stops returning items past offset 1000.
    if (offset > 1000) return response({ code: 200, comments: [], total, more: false });
    const slice = all.slice(offset, offset + 30);
    return response({ code: 200, comments: slice, total, more: offset + 30 < total });
  });

  const collected = [];
  for (let offset = 0; offset < total; offset += 30) {
    let page;
    try {
      page = await plugin.comments({ trackId: "1", offset });
    } catch {
      page = await plugin.comments({ trackId: "1", offset });
    }
    collected.push(...page.comments);
    assert.equal(page.more, offset + 30 < total, `offset=${offset}`);
  }
  assert.equal(collected.length, total);
  assert.deepEqual(collected.map(c => c.id), all.map(c => String(c.commentId)));
  assert.ok(calls.every(c => c.offset <= 1000));
  const btCalls = calls.filter(c => c.beforeTime > 0);
  assert.equal(btCalls.length, 4); // 990, 1020 (failed), 1020 (retried), 1050
  assert.equal(btCalls[1].beforeTime, btCalls[2].beforeTime);
  assert.ok(btCalls.every(c => c.offset === 0));
});

test("collections, follows, saved albums and My Page map NetEase endpoints accurately", async () => {
  const eapiCalls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: "http://p1.music.126.net/av.jpg" } });
    if (url.includes("/api/album/sublist")) {
      return response({ code: 200, hasMore: false, data: [{ id: 101, name: "Album A", picUrl: "http://p1.music.126.net/a.jpg", artists: [{ id: 5, name: "Artist" }] }] });
    }
    if (url.includes("/api/artist/sublist")) {
      return response({ code: 200, hasMore: false, data: [{ id: 5, name: "Artist", picUrl: "http://p1.music.126.net/ar.jpg" }] });
    }
    if (url.includes("/api/user/playlist")) {
      return response({ code: 200, more: false, playlist: [{ id: 9, name: "Mine", creator: { userId: 8, nickname: "Fixture" } }] });
    }
    if (url.includes("/api/v1/album/101")) {
      return response({ code: 200, album: { id: 101, name: "Album A", picUrl: "http://p1.music.126.net/a.jpg" }, songs: [song(1)] });
    }
    if (url.includes("/api/album/detail/dynamic")) return response({ code: 200, isSub: true });
    if (url.includes("/api/v1/artist/5")) {
      return response({ code: 200, artist: { id: 5, name: "Artist", followed: true }, hotSongs: [song(1)] });
    }
    if (url.includes("/api/artist/albums/5")) return response({ code: 200, hotAlbums: [], more: false });
    const { path, data } = decode(init.body);
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }
    eapiCalls.push({ path, data });
    return response({ code: 200 });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const acc = await plugin.account();
  assert.equal(acc.page, "me");

  const albums = await plugin.savedAlbums({ offset: 0 });
  assert.equal(albums.albums.length, 1);
  assert.equal(albums.albums[0].saved, true);
  assert.equal(albums.more, false);

  const albumPage = await plugin.album({ id: "101" });
  assert.equal(albumPage.album.saved, true);

  const artistPage = await plugin.artist({ id: "5" });
  assert.equal(artistPage.artist.following, true);

  const followed = await plugin.browse({ page: "followed:artists" });
  assert.deepEqual(followed.sections[0].artists.map(a => [a.id, a.following]), [["5", true]]);

  const me = await plugin.browse({ page: "me" });
  assert.equal(me.title, "Fixture");
  assert.ok(me.sections.some(s => s.title === "关注的歌手"));
  assert.ok(me.sections.some(s => s.title === "收藏的专辑"));
  assert.ok(me.sections.some(s => s.title === "创建的歌单"));

  await plugin.saveAlbum({ id: "101", on: true });
  await plugin.saveAlbum({ id: "101", on: false });
  await plugin.followArtist({ id: "5", on: true });
  await plugin.followArtist({ id: "5", on: false });
  await plugin.savePlaylist({ id: "9", on: true });
  await plugin.subscribeShow({ id: "7", on: false });
  assert.deepEqual(eapiCalls.map(c => c.path), [
    "/api/album/sub", "/api/album/unsub",
    "/api/artist/sub", "/api/artist/unsub",
    "/api/playlist/subscribe", "/api/djradio/unsub",
  ]);
  assert.equal(eapiCalls[3].data.artistIds, '["5"]');
});

test("suggest, recent, played, playlist management and comment actions work cleanly", async () => {
  const eapiCalls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: "http://p1.music.126.net/av.jpg" } });
    if (url.includes("/api/search/suggest/keyword")) {
      return response({ code: 200, result: { allMatch: [{ keyword: "夏影" }, { keyword: "夏影 麻枝准" }, { keyword: "夏影" }] } });
    }
    if (url.includes("/api/play-record/song/list")) {
      return response({ code: 200, data: { list: [{ playTime: 1000, data: song(2) }, { playTime: 900, data: song(1) }] } });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({ code: 200, playlist: { id: 9, trackCount: 3, trackIds: [{ id: 10 }, { id: 20 }, { id: 30 }] } });
    }
    if (url.includes("/hotcomments/")) return response({ code: 200, hotComments: [] });
    if (url.includes("/v1/resource/comments/")) {
      return response({ code: 200, comments: [{ commentId: 50, content: "old", likedCount: 1, liked: false, user: { nickname: "A" } }], total: 1, more: false });
    }
    const { path, data } = decode(init.body);
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [song(1), song(2)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 320000 }] });
    }
    eapiCalls.push({ path, data });
    if (path === "/api/playlist/create") return response({ code: 200, id: 77, playlist: { id: 77, name: data.name, creator: { userId: 8, nickname: "Fixture" } } });
    if (path === "/api/resource/comments/add") return response({ code: 200, comment: { commentId: 99, content: data.content, time: 123456, user: { nickname: "Fixture" } } });
    return response({ code: 200 });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  assert.deepEqual(await plugin.suggest({ query: "夏影" }), ["夏影", "夏影 麻枝准"]);
  assert.deepEqual(await plugin.suggest({ query: "   " }), []);

  const rec = await plugin.recent();
  assert.deepEqual(rec.map(t => t.id), ["2", "1"]);
  await plugin.played({ id: "2" });

  const created = await plugin.createPlaylist({ name: "新歌单" });
  assert.equal(created.id, "77");
  assert.equal(created.mine, true);
  await plugin.renamePlaylist({ id: "77", name: "改名歌单" });
  await plugin.movePlaylistTrack({ id: "9", from: 2, to: 0 });
  await plugin.deletePlaylist({ id: "77" });

  await plugin.comments({ trackId: "1" });
  await plugin.likeComment({ trackId: "1", commentId: "50", on: true });
  const posted = await plugin.postComment({ trackId: "1", text: "好听" });
  assert.equal(posted.id, "99");
  assert.equal(posted.text, "好听");

  const moveCall = eapiCalls.find(c => c.path === "/api/playlist/manipulate/tracks");
  assert.equal(moveCall.data.op, "update");
  assert.equal(moveCall.data.trackIds, "[30,10,20]");
  assert.deepEqual(eapiCalls.map(c => c.path), [
    "/api/feedback/weblog",
    "/api/playlist/create",
    "/api/playlist/update/name",
    "/api/playlist/manipulate/tracks",
    "/api/playlist/delete",
    "/api/v1/comment/like",
    "/api/resource/comments/add",
  ]);
});

test("scene roaming sends SCENE_RCMD subMode and like retries transient -460", async (t) => {
  t.mock.method(globalThis, "setTimeout", (fn) => { fn(); return 0; });
  let radioPayload = null;
  let likeAttempts = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    const { path, data } = decode(init.body);
    if (path === "/api/v1/radio/get") {
      radioPayload = data;
      return response({ code: 200, data: [song(3)] });
    }
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [song(3)], privileges: [{ id: 3, st: 0, pl: 320000 }] });
    }
    if (path === "/api/radio/like") {
      likeAttempts++;
      return response({ code: likeAttempts === 1 ? -460 : 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const tracks = await plugin.stationNext({ id: "SCENE:FOCUS" });
  assert.equal(radioPayload.mode, "SCENE_RCMD");
  assert.equal(radioPayload.subMode, "FOCUS");
  assert.deepEqual(tracks.map(track => track.id), ["3"]);

  await plugin.like({ id: "3", on: true });
  assert.equal(likeAttempts, 2);
});

test("comments translate NetEase emoji shortcodes while preserving unknown brackets", async () => {
  const { plugin } = await setup(async (url) => {
    if (url.includes("/hotcomments/")) return response({ code: 200, hotComments: [] });
    return response({
      code: 200,
      comments: [{
        commentId: 1,
        content: "好听[大哭][亲亲][未知标签]",
        beReplied: [{ user: { nickname: "B" }, content: "同感[哭哭]" }],
        user: { nickname: "A" },
      }],
      total: 1,
      more: false,
    });
  });
  const page = await plugin.comments({ trackId: "1" });
  assert.equal(page.comments[0].text, "好听😭😘[未知标签]\n\n回复：B：同感😭");
});

test("My Page quick links get covers; square, publisherPage, likeEpisode, recent albums and preferHires work", async () => {
  const eapiCalls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: "http://p1.music.126.net/av.jpg" } });
    if (url.includes("/api/artist/sublist")) return response({ code: 200, hasMore: false, data: [] });
    if (url.includes("/api/album/sublist")) return response({ code: 200, hasMore: false, data: [{ id: 101, name: "Album A", picUrl: "http://p1.music.126.net/a.jpg" }] });
    if (url.includes("/api/user/playlist")) return response({ code: 200, more: false, playlist: [{ id: 9, name: "Mine", coverImgUrl: "http://p1.music.126.net/p.jpg", creator: { userId: 8 } }] });
    if (url.includes("/api/play-record/song/list")) {
      return response({ code: 200, data: { list: [{ playTime: 1000, data: { ...song(1), al: { id: 6, name: "Al", picUrl: "http://p1.music.126.net/r.jpg" } } }] } });
    }
    if (url.includes("/api/playlist/highquality/tags")) return response({ code: 200, tags: [{ name: "ACG" }] });
    if (url.includes("/api/playlist/highquality/list")) {
      return response({ code: 200, more: true, lasttime: 1700000000000, playlists: [{ id: 88, name: "ACG 精选", coverImgUrl: "http://p1.music.126.net/sq.jpg" }] });
    }
    if (url.includes("/api/djradio/get/byuser/v1")) {
      return response({ code: 200, djRadios: [{ id: 55, name: "电台 A", picUrl: "http://p1.music.126.net/dj.jpg", dj: { userId: 32953014, nickname: "主播 A", avatarUrl: "http://p1.music.126.net/djav.jpg" } }] });
    }
    const { path, data } = decode(init.body);
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [{ ...song(1), al: { id: 6, name: "Al", picUrl: "http://p1.music.126.net/r.jpg" } }], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }
    eapiCalls.push({ path, data });
    if (path === "/api/song/enhance/player/url/v1") {
      return response({ code: 200, data: [{ id: 1, code: 200, url: "https://m1.music.126.net/hires.flac", type: "flac", level: "hires", freeTrialInfo: null }] });
    }
    return response({ code: 200 });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  globalThis.host.setting = (key) => (key === "preferHires" ? "true" : "");

  const me = await plugin.browse({ page: "me" });
  const quick = me.sections.find(s => s.title === "常用入口");
  assert.equal(quick.links.length, 6);
  assert.ok(quick.links.every(l => l.imageUrl.startsWith("https://p1.music.126.net/")));

  const square = await plugin.browse({ page: "square" });
  assert.equal(square.sections[0].playlists[0].id, "88");
  assert.equal(square.sections[1].links[0].title, "ACG");
  const tagSquare = await plugin.browse({ page: square.sections[1].links[0].page });
  assert.equal(tagSquare.title, "ACG · 精选歌单");

  const dj = await plugin.browse({ page: "dj:32953014" });
  assert.equal(dj.title, "主播 A");
  assert.equal(dj.sections[0].shows[0].publisherPage, "dj:32953014");

  await plugin.likeEpisode({ id: "program:999:1", on: true });
  const stream = await plugin.stream({ id: "1", quality: "lossless" });
  assert.equal(stream.quality, "lossless");
  assert.equal(eapiCalls[0].path, "/api/resource/like");
  assert.equal(eapiCalls[0].data.threadId, "A_DJ_1_999");
  assert.equal(eapiCalls[1].data.level, "hires");
  assert.equal(eapiCalls[1].data.encodeType, "flac");
});

test("square caps featured playlists at 18, matches non-overlapping category covers, and paginates with lasttime", async () => {
  const highqualityCalls = [];
  const allPlaylists = Array.from({ length: 42 }, (_, i) => ({
    id: 1000 + i,
    name: `HQ ${i}`,
    coverImgUrl: `http://p1.music.126.net/hq-${i}.jpg`,
    updateTime: 1700000000000 - i * 1000,
    tags: i === 25 ? ["ACG"] : i === 26 ? ["摇滚"] : ["华语"],
  }));
  // Include a duplicate ID inside page 1 to verify deduplication.
  allPlaylists.splice(3, 0, { ...allPlaylists[0] });

  const { plugin } = await setup(async (url) => {
    if (url.includes("/api/playlist/highquality/tags")) {
      return response({
        code: 200,
        tags: [
          { name: "ACG" },
          { name: "ACG" },
          { name: "摇滚" },
          ...Array.from({ length: 22 }, (_, i) => ({ name: `Tag${i}` })),
        ],
      });
    }
    if (url.includes("/api/playlist/highquality/list")) {
      const parsed = new URL(url);
      const lasttime = Number(parsed.searchParams.get("lasttime") || 0);
      const before = parsed.searchParams.get("before");
      assert.equal(before, null, "highquality/list must use lasttime instead of before");
      highqualityCalls.push({ cat: parsed.searchParams.get("cat"), limit: Number(parsed.searchParams.get("limit")), lasttime });
      if (lasttime > 0) {
        const nextPage = allPlaylists.filter(p => p.updateTime < lasttime);
        return response({ code: 200, more: false, lasttime: nextPage.at(-1)?.updateTime || 0, playlists: nextPage });
      }
      return response({ code: 200, more: true, lasttime: allPlaylists.at(-1).updateTime, playlists: allPlaylists });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const square = await plugin.browse({ page: "square" });
  const featured = square.sections[0];
  const categories = square.sections[1];
  assert.equal(featured.playlists.length, 18);
  assert.equal(new Set(featured.playlists.map(p => p.id)).size, 18);
  assert.equal(categories.links.length, 24);
  assert.equal(new Set(categories.links.map(l => l.title)).size, 24);

  const featuredCovers = new Set(featured.playlists.map(p => p.imageUrl));
  const categoryCovers = categories.links.map(l => l.imageUrl);
  assert.ok(categoryCovers.every(url => url && !featuredCovers.has(url)), "category covers must not overlap with featured playlists");
  assert.equal(new Set(categoryCovers).size, 24, "category covers must be unique when spare pool is sufficient");
  // ACG and 摇滚 should prefer tag-matched spare covers (hq-25 and hq-26).
  assert.match(categories.links.find(l => l.title === "ACG").imageUrl, /hq-25\.jpg/);
  assert.match(categories.links.find(l => l.title === "摇滚").imageUrl, /hq-26\.jpg/);

  assert.equal(featured.morePage, `square:tag:${encodeURIComponent("全部")}:${1700000000000 - 17 * 1000}`);
  const page2 = await plugin.browse({ page: featured.morePage });
  const page1Ids = new Set(featured.playlists.map(p => p.id));
  assert.ok(page2.sections[0].playlists.length > 0);
  assert.ok(page2.sections[0].playlists.every(p => !page1Ids.has(p.id)), "page 2 must not repeat page 1 playlists");
  assert.equal(highqualityCalls[1].lasttime, 1700000000000 - 17 * 1000);
});

test("charts groups official/genre/global charts, filters sponsored charts, and deduplicates", async () => {
  const { plugin } = await setup(async (url) => {
    if (url.endsWith("/api/toplist/detail/v2")) return response({ code: 200, data: [] });
    if (url.endsWith("/api/toplist/detail")) {
      return response({
        code: 200,
        list: [
          { id: 1, name: "飙升榜", ToplistType: "S", coverImgUrl: "http://p1.music.126.net/c1.jpg" },
          { id: 1, name: "飙升榜", ToplistType: "S", coverImgUrl: "http://p1.music.126.net/c1.jpg" },
          { id: 2, name: "热歌榜", ToplistType: "H", coverImgUrl: "http://p1.music.126.net/c2.jpg" },
          { id: 3, name: "荣耀音乐热歌榜", ToplistType: "H", coverImgUrl: "http://p1.music.126.net/c3.jpg" },
          { id: 4, name: "网易云ACG榜", coverImgUrl: "http://p1.music.126.net/c4.jpg" },
          { id: 5, name: "美国Billboard榜", coverImgUrl: "http://p1.music.126.net/c5.jpg" },
          { id: 6, name: "特斯拉车友爱听榜", coverImgUrl: "http://p1.music.126.net/c6.jpg" },
          { id: 7, name: "黑胶VIP爱听榜", coverImgUrl: "http://p1.music.126.net/c7.jpg" },
        ],
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const charts = await plugin.browse({ page: "charts" });
  assert.deepEqual(charts.sections.map(s => s.title), ["官方榜", "曲风与特色榜", "全球与语种榜"]);
  assert.deepEqual(charts.sections[0].playlists.map(p => p.name), ["飙升榜", "热歌榜"]);
  assert.deepEqual(charts.sections[1].playlists.map(p => p.name), ["网易云ACG榜"]);
  assert.deepEqual(charts.sections[2].playlists.map(p => p.name), ["美国Billboard榜"]);
});

test("home deduplicates radar playlists against recommendations; guest home, recommendations, me, daily:categories and stations avoid duplicate/blank covers", async () => {
  // 1. Guest home gives all quick links non-overlapping covers from the tail of discovery playlists.
  const { plugin: guest } = await setup(async (url) => {
    if (url.includes("/api/personalized/playlist")) {
      return response({
        code: 200,
        result: Array.from({ length: 20 }, (_, i) => ({
          id: 500 + i,
          name: `Guest PL ${i}`,
          picUrl: `http://p1.music.126.net/g-${i}.jpg`,
        })),
      });
    }
    throw new Error(`Unexpected guest request: ${url}`);
  });
  const guestHome = await guest.home();
  const guestLinks = guestHome.sections.filter(s => s.links).flatMap(s => s.links);
  const guestFrontCovers = new Set(guestHome.sections.find(s => s.playlists).playlists.slice(0, 12).map(p => p.imageUrl));
  assert.equal(guestLinks.length, 6);
  assert.ok(guestLinks.every(l => l.imageUrl && !guestFrontCovers.has(l.imageUrl)));
  assert.equal(new Set(guestLinks.map(l => l.imageUrl)).size, 6);

  // 2. Cold-start daily:categories and stations hydrate covers; recommendations strips PRIVATE_RADAR; home deduplicates radar; me avoids lower covers.
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: "http://p1.music.126.net/av.jpg" } });
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: {
          categorys: [{
            categoryId: 1000,
            categoryName: "曲风",
            tagVOList: Array.from({ length: 12 }, (_, i) => ({ tagId: 10000 + i, tagName: `Style${i}` })),
          }],
        },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({
        code: 200,
        recommend: [
          { id: 3136952023, name: "私人雷达", picUrl: "http://p1.music.126.net/pr.jpg" },
          { id: 2829896389, name: "日系私人雷达", picUrl: "http://p1.music.126.net/jp.jpg" },
          { id: 2829896389, name: "日系私人雷达", picUrl: "http://p1.music.126.net/jp.jpg" },
          ...Array.from({ length: 11 }, (_, i) => ({ id: 200 + i, name: `Rec ${i}`, picUrl: `http://p1.music.126.net/rec-${i}.jpg` })),
        ],
      });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({
        code: 200,
        result: Array.from({ length: 24 }, (_, i) => ({ id: 800 + i, name: `Pub ${i}`, picUrl: `http://p1.music.126.net/pub-${i}.jpg` })),
      });
    }
    if (url.includes("/api/v3/discovery/recommend/songs")) {
      return response({ code: 200, data: { dailySongs: [song(1)] } });
    }
    if (url.includes("/api/batch")) {
      return response({
        code: 200,
        "/api/pc/customize/block/page": {
          code: 200,
          data: {
            blocks: [{
              code: "CUSTOMIZE_PLAYLIST_MGC",
              uiElement: { mainTitle: { title: "雷达歌单" } },
              creatives: [
                { creativeId: "2829896389", resources: [{ resourceId: "2829896389", uiElement: { mainTitle: { title: "日系私人雷达" }, image: { imageUrl: "http://p1.music.126.net/jp.jpg" } } }] },
                { creativeId: "2829896390", resources: [{ resourceId: "2829896390", uiElement: { mainTitle: { title: "欧美私人雷达" }, image: { imageUrl: "http://p1.music.126.net/en.jpg" } } }] },
              ],
            }],
          },
        },
        "/api/homepage/block/page": { code: 200, data: { blocks: [] } },
        "/api/pc/daily/rcmd/block": { code: 200, data: { items: [] } },
        "/api/pc/recent/listen/list": { code: 200, data: { resources: [] } },
      });
    }
    if (url.includes("/api/artist/sublist")) return response({ code: 200, hasMore: false, data: [] });
    if (url.includes("/api/album/sublist")) {
      return response({
        code: 200,
        hasMore: false,
        data: [{ id: 101, name: "Album A", picUrl: "http://p1.music.126.net/lower-alb.jpg" }],
      });
    }
    if (url.includes("/api/user/playlist")) {
      return response({
        code: 200,
        more: false,
        playlist: [{ id: 9, name: "Mine", coverImgUrl: "http://p1.music.126.net/lower-pl.jpg", creator: { userId: 8 } }],
      });
    }
    if (url.includes("/api/play-record/song/list")) {
      return response({
        code: 200,
        data: { list: [{ playTime: 1000, data: { ...song(1), al: { id: 6, name: "Al", picUrl: "http://p1.music.126.net/lower-alb.jpg" } } }] },
      });
    }
    const { path } = decode(init.body);
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [{ ...song(1), al: { id: 6, name: "Al", picUrl: "http://p1.music.126.net/daily-1.jpg" } }], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const dailyCats = await plugin.browse({ page: "daily:categories" });
  const catCovers = dailyCats.sections[0].links.map(l => l.imageUrl);
  assert.ok(catCovers.every(Boolean), "cold-start daily:categories must hydrate covers");
  assert.equal(new Set(catCovers).size, 12);

  const recs = await plugin.browse({ page: "recommendations" });
  assert.ok(!recs.sections[0].playlists.some(p => p.id === "3136952023"));
  assert.equal(recs.sections[0].playlists.filter(p => p.id === "2829896389").length, 1);

  const signedHome = await plugin.home();
  const radarSection = signedHome.sections.find(s => s.title === "雷达歌单");
  assert.deepEqual(radarSection.playlists.map(p => p.id), ["2829896390"]);

  const me = await plugin.browse({ page: "me" });
  const meLinks = me.sections.find(s => s.title === "常用入口").links;
  assert.equal(meLinks.length, 6);
  assert.ok(meLinks.every(l => l.imageUrl && !l.imageUrl.includes("lower-alb.jpg") && !l.imageUrl.includes("lower-pl.jpg")));
  assert.equal(new Set(meLinks.map(l => l.imageUrl)).size, 6);
});

test("song details and static pages are cached per account, never cache failures, and reset on sign-out", async () => {
  let detailBatches = [];
  let squareCalls = 0;
  let failChartsOnce = true;
  let chartCalls = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("/api/playlist/highquality/tags")) { squareCalls++; return response({ code: 200, tags: [] }); }
    if (url.includes("/api/playlist/highquality/list")) return response({ code: 200, more: false, playlists: [] });
    if (url.endsWith("/api/toplist/detail/v2")) return response({ code: 200, data: [] });
    if (url.endsWith("/api/toplist/detail")) {
      chartCalls++;
      if (failChartsOnce) { failChartsOnce = false; throw new Error("synthetic outage"); }
      return response({ code: 200, list: [{ id: 1, name: "飙升榜", ToplistType: "S" }] });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({ code: 200, playlist: { id: 9, trackCount: 3, trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }] } });
    }
    const { path, data } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    const ids = JSON.parse(data.c).map(item => item.id);
    detailBatches.push(ids);
    return response({ code: 200, songs: ids.map(id => song(id)), privileges: ids.map(id => ({ id, st: 0, pl: 320000 })) });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

  const first = await plugin.playlist({ id: "9" });
  const second = await plugin.playlist({ id: "9" });
  assert.deepEqual(first.tracks.map(t => t.id), ["1", "2", "3"]);
  assert.deepEqual(second.tracks.map(t => t.id), ["1", "2", "3"]);
  assert.equal(detailBatches.length, 1, "second open must reuse cached song details");

  await plugin.browse({ page: "square" });
  await plugin.browse({ page: "square" });
  assert.equal(squareCalls, 1);

  await assert.rejects(plugin.browse({ page: "charts" }), /无法读取网易云音乐/);
  const charts = await plugin.browse({ page: "charts" });
  assert.equal(charts.sections[0].title, "官方榜");
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 2, "failure is retried once, success is then cached");

  plugin.signOut();
  await plugin.browse({ page: "square" });
  assert.equal(squareCalls, 2, "sign-out must drop cached pages");
});

// --- v0.2.8 reliability & discovery UX regressions (F1-F13) ---

const fullPrivilege = (id) => ({ id, st: 0, pl: 320000 });
const signedInSession = (musicU = "synthetic-session", id = "8", name = "Fixture") => ({
  cookies: { MUSIC_U: musicU },
  profile: { id, name },
});

function makeDetailResponse(ids, privilegeFn = fullPrivilege) {
  return response({
    code: 200,
    songs: ids.map((id) => song(id)),
    privileges: ids.map((id) => privilegeFn(id)),
  });
}

function parseManipulateParams(url, init) {
  if (url.includes("/eapi/")) return decode(init.body).data;
  return Object.fromEntries(new URLSearchParams(init.body));
}

// F1 & F13: category daily links include categoryId, omit repetitive subtitles,
// and send exact query parameters for every tag including legacy daily:tag:<id>.
test("F1/F13: daily:categories emits tag:category pages without repetitive subtitles and queries exact params", async () => {
  const { plugin: guest } = await setup(async () => {
    throw new Error("unexpected guest request");
  });
  await assert.rejects(guest.browse({ page: "daily:categories" }), { code: "signIn" });
  await assert.rejects(guest.browse({ page: "daily:tag:10010:1000" }), { code: "signIn" });

  const catalog = {
    10010: { name: "民谣", songs: [101, 102] },
    10004: { name: "电音", songs: [201, 202] },
    10015: { name: "二次元", songs: [301, 302] },
  };
  const requests = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: {
          categorys: [
            {
              categoryId: 1000,
              categoryName: "曲风",
              tagVOList: [
                { tagId: 10010, tagName: "民谣" },
                { tagId: 10004, tagName: "电音" },
                { tagId: 10015, tagName: "二次元" },
              ],
            },
            {
              categoryId: 1001,
              categoryName: "情绪",
              tagVOList: [{ tagId: 20001, tagName: "治愈" }],
            },
          ],
        },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({
        code: 200,
        recommend: Array.from({ length: 6 }, (_, i) => ({
          id: 900 + i,
          name: `精选合集 ${i}`,
          picUrl: `http://p1.music.126.net/cat-pool-${i}.jpg`,
        })),
      });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({
        code: 200,
        result: Array.from({ length: 6 }, (_, i) => ({
          id: 950 + i,
          name: `推荐合集 ${i}`,
          picUrl: `http://p1.music.126.net/cat-pub-${i}.jpg`,
        })),
      });
    }
    if (url.includes("/api/homepage/category/daily/song/list")) {
      const parsed = new URL(url);
      const source = parsed.searchParams.get("source");
      const categoryId = parsed.searchParams.get("categoryId");
      const tagId = parsed.searchParams.get("tagId");
      const songId = parsed.searchParams.get("songId");
      requests.push({ source, categoryId, tagId, songId });
      const entry = catalog[Number(tagId)];
      return response({
        code: 200,
        data: {
          dailySongs: entry.songs.map((id) => song(id)),
          tags: {
            categoryId: Number(categoryId),
            categoryName: "曲风",
            tagVOList: [{ tagId: Number(tagId), tagName: entry.name }],
          },
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const categories = await plugin.browse({ page: "daily:categories" });
  assert.deepEqual(categories.sections.map((s) => s.title), ["曲风", "情绪"]);
  assert.deepEqual(
    categories.sections[0].links.map((l) => [l.title, l.page]),
    [
      ["民谣", "daily:tag:10010:1000"],
      ["电音", "daily:tag:10004:1000"],
      ["二次元", "daily:tag:10015:1000"],
    ],
  );
  assert.deepEqual(
    categories.sections[1].links.map((l) => [l.title, l.page]),
    [["治愈", "daily:tag:20001:1001"]],
  );
  for (const link of categories.sections.flatMap((s) => s.links)) {
    assert.ok(!link.subtitle, `expected no repetitive subtitle on ${link.title}, got ${link.subtitle}`);
    assert.doesNotMatch(String(link.subtitle || ""), /(曲风|情绪)日推/);
  }

  for (const [page, tagId, title, expectedTracks] of [
    ["daily:tag:10010:1000", "10010", "民谣 · 分类日推", ["101", "102"]],
    ["daily:tag:10004:1000", "10004", "电音 · 分类日推", ["201", "202"]],
    ["daily:tag:10015:1000", "10015", "二次元 · 分类日推", ["301", "302"]],
  ]) {
    const result = await plugin.browse({ page });
    assert.equal(result.title, title, page);
    assert.deepEqual(result.sections[0].tracks.map((t) => t.id), expectedTracks, page);
    assert.deepEqual(requests.at(-1), {
      source: "homepage",
      categoryId: "1000",
      tagId,
      songId: "0",
    }, page);
  }
  assert.equal(requests.length, 3);
  // Reopening an already loaded tag (both explicit and cached legacy form) reuses
  // the per-session cache without hitting NetEase's rate-limited endpoint again.
  for (const page of ["daily:tag:10010:1000", "daily:tag:10010"]) {
    const cached = await plugin.browse({ page });
    assert.equal(cached.title, "民谣 · 分类日推", page);
    assert.deepEqual(cached.sections[0].tracks.map((t) => t.id), ["101", "102"], page);
  }
  assert.equal(requests.length, 3);
});

// F1: disordered multi-tag responses resolve the matching tag; mismatched or
// incomplete category responses fail explicitly instead of showing wrong tracks.
test("F1: daily:tag handles disordered multi-tag responses and rejects mismatches or missing payloads", async (t) => {
  let nowMs = Date.parse("2026-12-20T04:30:00Z");
  t.mock.method(Date, "now", () => nowMs);
  let payload = {
    dailySongs: [song(401), song(402)],
    tags: {
      categoryId: 1000,
      categoryName: "曲风",
      tagVOList: [
        { tagId: 99999, tagName: "其他" },
        { tagId: 10010, tagName: "民谣" },
      ],
    },
  };
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/homepage/category/daily/song/list")) {
      return response({ code: 200, data: payload });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const valid = await plugin.browse({ page: "daily:tag:10010:1000" });
  assert.equal(valid.title, "民谣 · 分类日推");
  assert.deepEqual(valid.sections[0].tracks.map((t) => t.id), ["401", "402"]);

  // Legacy 2-segment daily:tag:<tagId> must accept valid responses even when the
  // server's categoryId is not a multiple of 1000 (e.g. 1001 vs heuristic 2000),
  // whereas an explicit mismatched categoryId in 3-segment form must reject.
  payload = {
    dailySongs: [song(403)],
    tags: {
      categoryId: 1001,
      categoryName: "情绪",
      tagVOList: [{ tagId: 20001, tagName: "治愈" }],
    },
  };
  const legacyNonMultiple = await plugin.browse({ page: "daily:tag:20001" });
  assert.equal(legacyNonMultiple.title, "治愈 · 分类日推");
  assert.deepEqual(legacyNonMultiple.sections[0].tracks.map((t) => t.id), ["403"]);
  await assert.rejects(
    plugin.browse({ page: "daily:tag:20001:2000" }),
    (error) => error.code === "unavailable" && /暂时没拿到这个分类的推荐/.test(error.message),
  );

  // Advance past the 10-minute daily:tag cache TTL so invalid payload cases hit fetch.
  nowMs += 11 * 60 * 1000;

  const invalidPayloads = [
    ["mismatched tag", {
      dailySongs: [song(501)],
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10015, tagName: "二次元" }] },
    }],
    ["mismatched categoryId", {
      dailySongs: [song(502)],
      tags: { categoryId: 1001, categoryName: "情绪", tagVOList: [{ tagId: 10010, tagName: "民谣" }] },
    }],
    ["whitespace-only tagName", {
      dailySongs: [song(506)],
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10010, tagName: "   " }] },
    }],
    ["missing tags", { dailySongs: [song(503)] }],
    ["missing tagVOList", {
      dailySongs: [song(504)],
      tags: { categoryId: 1000, categoryName: "曲风" },
    }],
    ["empty tagVOList", {
      dailySongs: [song(505)],
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [] },
    }],
    ["missing dailySongs", {
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10010, tagName: "民谣" }] },
    }],
    ["null dailySongs", {
      dailySongs: null,
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10010, tagName: "民谣" }] },
    }],
    ["non-empty dailySongs with no valid numeric IDs", {
      dailySongs: [{ name: "Broken Song" }],
      tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10010, tagName: "民谣" }] },
    }],
  ];
  for (const [label, badData] of invalidPayloads) {
    payload = badData;
    await assert.rejects(
      plugin.browse({ page: "daily:tag:10010:1000" }),
      (error) => {
        assert.equal(error.code, "unavailable", label);
        assert.match(error.message, /暂时没拿到这个分类的推荐/, label);
        return true;
      },
    );
  }
});

// F1 anti-405 cache: daily:tag caches successes for up to 10 minutes (clamped
// to the 06:00 UTC+8 refresh boundary) and never caches transient 405 errors.
test("F1: daily:tag caches successes across repeat opens, expires at 06:00 UTC+8, and never caches 405 errors", async (t) => {
  let nowMs = Date.parse("2026-12-20T21:58:00Z"); // 2026-12-21 05:58 UTC+8
  t.mock.method(Date, "now", () => nowMs);
  let calls = 0;
  let rateLimited = true;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/homepage/category/daily/song/list")) {
      calls++;
      if (rateLimited) return response({ code: 405, message: "操作频繁，请稍候再试" });
      return response({
        code: 200,
        data: {
          dailySongs: [song(calls === 2 ? 701 : 702)],
          tags: { categoryId: 1000, categoryName: "曲风", tagVOList: [{ tagId: 10015, tagName: "二次元" }] },
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      if (path === "/api/album/sub") return response({ code: 200 });
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  // 405 must reject cleanly and must NOT be cached.
  await assert.rejects(plugin.browse({ page: "daily:tag:10015:1000" }), { neteaseCode: 405 });
  assert.equal(calls, 1);

  rateLimited = false;
  const first = await plugin.browse({ page: "daily:tag:10015:1000" });
  assert.equal(calls, 2);
  assert.deepEqual(first.sections[0].tracks.map((tr) => tr.id), ["701"]);

  // Reopening 1 minute later (05:59 UTC+8) reuses cache without calling the API.
  nowMs += 60 * 1000;
  await plugin.saveAlbum({ id: "123", on: true });
  const cached = await plugin.browse({ page: "daily:tag:10015:1000" });
  assert.equal(calls, 2);
  assert.deepEqual(cached.sections[0].tracks.map((tr) => tr.id), ["701"]);

  // Crossing 06:00 UTC+8 (06:01, only 3 minutes after fetch) invalidates the cache.
  nowMs = Date.parse("2026-12-20T22:01:00Z"); // 2026-12-21 06:01 UTC+8
  const refreshed = await plugin.browse({ page: "daily:tag:10015:1000" });
  assert.equal(calls, 3);
  assert.deepEqual(refreshed.sections[0].tracks.map((tr) => tr.id), ["702"]);
});

// F2: remote reorder/insert must abort local drag without mutating the playlist,
// keep rejecting until refreshed, and then allow consecutive moves.
test("F2: movePlaylistTrack rejects stale order after remote insert without overwriting snapshot and succeeds after refresh", async () => {
  let serverOrder = [1, 2, 3];
  const manipulateCalls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({
        code: 200,
        playlist: {
          id: 5,
          name: "My List",
          creator: { userId: 8, nickname: "Fixture" },
          trackCount: serverOrder.length,
          trackIds: serverOrder.map((id) => ({ id })),
        },
      });
    }
    if (url.includes("/playlist/manipulate/tracks")) {
      const data = parseManipulateParams(url, init);
      manipulateCalls.push(data);
      serverOrder = JSON.parse(data.trackIds);
      return response({ code: 200 });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const initial = await plugin.playlist({ id: "5" });
  assert.deepEqual(initial.tracks.map((t) => t.id), ["1", "2", "3"]);

  // Simulate another device inserting track 4 at the front.
  serverOrder = [4, 1, 2, 3];
  await assert.rejects(
    plugin.movePlaylistTrack({ id: "5", from: 0, to: 2 }),
    /歌单已在其他设备更新，请刷新后重新拖动/,
  );
  assert.equal(manipulateCalls.length, 0);

  // Repeating before refresh must still reject (snapshot not silently overwritten).
  await assert.rejects(
    plugin.movePlaylistTrack({ id: "5", from: 0, to: 2 }),
    /歌单已在其他设备更新，请刷新后重新拖动/,
  );
  assert.equal(manipulateCalls.length, 0);

  const refreshed = await plugin.playlist({ id: "5" });
  assert.deepEqual(refreshed.tracks.map((t) => t.id), ["4", "1", "2", "3"]);

  await plugin.movePlaylistTrack({ id: "5", from: 0, to: 2 });
  await plugin.movePlaylistTrack({ id: "5", from: 3, to: 0 });
  assert.equal(manipulateCalls.length, 2);
  assert.equal(manipulateCalls[0].op, "update");
  assert.equal(manipulateCalls[0].trackIds, "[1,2,4,3]");
  assert.equal(manipulateCalls[1].op, "update");
  assert.equal(manipulateCalls[1].trackIds, "[3,1,2,4]");
});

// F2: local removals must update the order snapshot so the next valid drag does
// not raise a false conflict.
test("F2: removeFromPlaylist updates order snapshot so subsequent movePlaylistTrack succeeds", async () => {
  let serverOrder = [10, 20, 30, 40];
  const manipulateCalls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({
        code: 200,
        playlist: {
          id: 5,
          name: "Editable List",
          creator: { userId: 8, nickname: "Fixture" },
          trackCount: serverOrder.length,
          trackIds: serverOrder.map((id) => ({ id })),
        },
      });
    }
    if (url.includes("/playlist/manipulate/tracks")) {
      const data = parseManipulateParams(url, init);
      manipulateCalls.push(data);
      const ids = JSON.parse(data.trackIds).map(Number);
      if (data.op === "del") {
        const removed = new Set(ids);
        serverOrder = serverOrder.filter((id) => !removed.has(id));
      } else if (data.op === "update") {
        serverOrder = ids;
      }
      return response({ code: 200 });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  await plugin.playlist({ id: "5" });
  await plugin.removeFromPlaylist({ id: "5", trackIds: ["20"] });
  assert.deepEqual(serverOrder, [10, 30, 40]);

  await plugin.movePlaylistTrack({ id: "5", from: 2, to: 0 });
  assert.equal(manipulateCalls.length, 2);
  assert.equal(manipulateCalls[0].op, "del");
  assert.equal(manipulateCalls[1].op, "update");
  assert.equal(manipulateCalls[1].trackIds, "[40,10,30]");
});

// F3: trimming the song cache past 4000 entries must happen only after building
// the current playlist result, both on first load and on reload.
test("F3: songDetails cache eviction past 4000 entries never marks current playlist tracks unavailable", async () => {
  const lists = new Map([
    ["1", Array.from({ length: 1000 }, (_, i) => i + 1)],
    ["2", Array.from({ length: 1000 }, (_, i) => i + 1001)],
    ["3", Array.from({ length: 1000 }, (_, i) => i + 2001)],
    ["4", Array.from({ length: 1000 }, (_, i) => i + 3001)],
    ["5", [...Array.from({ length: 999 }, (_, i) => i + 1), 4001]],
  ]);
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/api/v6/playlist/detail")) {
      const id = new URL(url).searchParams.get("id");
      const ids = lists.get(id);
      return response({
        code: 200,
        playlist: {
          id: Number(id),
          name: `List ${id}`,
          trackCount: ids.length,
          trackIds: ids.map((tid) => ({ id: tid })),
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse(JSON.parse(data.c).map((item) => item.id));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  for (const id of ["1", "2", "3", "4"]) {
    const loaded = await plugin.playlist({ id });
    assert.equal(loaded.tracks.filter((t) => t.unavailable).length, 0, `list ${id}`);
  }

  const expectedIds = lists.get("5").map(String);
  const fifthFirst = await plugin.playlist({ id: "5" });
  assert.deepEqual(fifthFirst.tracks.map((t) => t.id), expectedIds);
  assert.equal(fifthFirst.tracks.filter((t) => t.unavailable).length, 0, "first load of list 5");

  const fifthReload = await plugin.playlist({ id: "5" });
  assert.deepEqual(fifthReload.tracks.map((t) => t.id), expectedIds);
  assert.equal(fifthReload.tracks.filter((t) => t.unavailable).length, 0, "reload of list 5");
});

// F4: expired cached song records must not mask tracks omitted from a fresh
// detail response after the 5-minute TTL elapses.
test("F4: expired songDetails cache does not mask freshly removed tracks", async (t) => {
  let now = 1700000000000;
  t.mock.method(Date, "now", () => now);
  let detailCalls = 0;
  let presentIds = new Set([42, 43]);
  let trackOrder = [42];

  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/api/v6/playlist/detail")) {
      return response({
        code: 200,
        playlist: {
          id: 10,
          name: "Expiring",
          trackCount: trackOrder.length,
          trackIds: trackOrder.map((id) => ({ id })),
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      detailCalls++;
      const requested = JSON.parse(data.c).map((item) => item.id);
      const present = requested.filter((id) => presentIds.has(id));
      return makeDetailResponse(present);
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const initial = await plugin.playlist({ id: "10" });
  assert.equal(initial.tracks[0].id, "42");
  assert.equal(initial.tracks[0].unavailable, false);
  assert.equal(detailCalls, 1);

  now += 310_000;
  presentIds = new Set();
  const afterExpiry = await plugin.playlist({ id: "10" });
  assert.equal(detailCalls, 2);
  assert.equal(afterExpiry.tracks.length, 1);
  assert.equal(afterExpiry.tracks[0].id, "42");
  assert.equal(afterExpiry.tracks[0].unavailable, true);

  // Also verify partial removal keeps order and only marks the missing track unavailable.
  trackOrder = [42, 43];
  presentIds = new Set([42, 43]);
  const bothPresent = await plugin.playlist({ id: "10" });
  assert.deepEqual(bothPresent.tracks.map((tr) => [tr.id, tr.unavailable]), [["42", false], ["43", false]]);

  now += 310_000;
  presentIds = new Set([43]);
  const partial = await plugin.playlist({ id: "10" });
  assert.deepEqual(partial.tracks.map((tr) => [tr.id, tr.unavailable]), [["42", true], ["43", false]]);
});

// F3/F4: song privilege cache entries are isolated per session object.
test("F3/F4: songDetails cache is isolated across sign-out and account switch", async () => {
  const detailUsers = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) {
      return response({ code: 803 }, ["MUSIC_U=synthetic-b; Path=/"]);
    }
    if (url.includes("account/get")) {
      const isB = init.headers?.Cookie?.includes("synthetic-b");
      return response({
        code: 200,
        profile: { userId: isB ? 2 : 1, nickname: isB ? "User B" : "User A" },
      });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({
        code: 200,
        playlist: { id: 20, name: "Shared", trackCount: 1, trackIds: [{ id: 77 }] },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      const musicU = data.header.MUSIC_U || "guest";
      detailUsers.push(musicU);
      const pl = musicU === "synthetic-a" ? 320000 : 0;
      return makeDetailResponse([77], (id) => ({ id, st: 0, pl }));
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession("synthetic-a", "1", "User A"));

  const userA = await plugin.playlist({ id: "20" });
  assert.equal(userA.tracks[0].unavailable, false);

  plugin.signOut();
  const guest = await plugin.playlist({ id: "20" });
  assert.equal(guest.tracks[0].unavailable, true);

  assert.equal((await plugin.signIn()).id, "2");
  const userB = await plugin.playlist({ id: "20" });
  assert.equal(userB.tracks[0].unavailable, true);
  assert.deepEqual(detailUsers, ["synthetic-a", "guest", "synthetic-b"]);
});

// F5: guest home prioritizes public playlists and public browse links ahead of
// clearly labeled login-gated entries while making only one request and keeping
// all 6 link covers distinct from every displayed playlist across pool sizes.
test("F5: guest home prioritizes public discovery before login-gated links with unique non-overlapping covers", async () => {
  const placeholder = "http://p2.music.126.net/obj/wo3DlcOGw6DClTvDisK1/emptyPlaylist.png";
  for (const [total, expectedShown] of [[20, 12], [26, 18], [36, 24]]) {
    let calls = 0;
    const { plugin } = await setup(async (url) => {
      calls++;
      assert.ok(url.includes("/api/personalized/playlist"), `unexpected guest request: ${url}`);
      return response({
        code: 200,
        result: Array.from({ length: total }, (_, i) => ({
          id: 500 + i,
          name: `Public Playlist ${i}`,
          // Inject emptyPlaylist.png into the first spare slot of the 36-item pool to verify filtering.
          picUrl: total === 36 && i === expectedShown ? placeholder : `http://p1.music.126.net/guest-${i}.jpg`,
        })),
      });
    });

    const page = await plugin.home();
    assert.equal(calls, 1, `total=${total}`);
    assert.equal(page.sections[0].title, "推荐歌单", `total=${total}`);
    assert.equal(page.sections[0].playlists.length, expectedShown, `total=${total}`);
    assert.equal(page.sections[1].title, "探索音乐", `total=${total}`);
    assert.deepEqual(page.sections[1].links.map((l) => l.page), ["square", "charts"], `total=${total}`);
    const gated = page.sections.at(-1);
    assert.equal(gated.title, "登录后可用", `total=${total}`);
    assert.deepEqual(gated.links.map((l) => l.page), ["daily", "radar", "record:week", "cloud:0"], `total=${total}`);

    const allLinks = page.sections.filter((s) => s.links).flatMap((s) => s.links);
    assert.equal(allLinks.length, 6, `total=${total}`);
    const displayedCovers = new Set(page.sections[0].playlists.map((p) => p.imageUrl));
    const linkCovers = allLinks.map((l) => l.imageUrl);
    assert.ok(
      linkCovers.every((url) => url && !url.includes("emptyPlaylist.png") && !displayedCovers.has(url)),
      `total=${total} links overlapped displayed playlists or used placeholder`,
    );
    assert.equal(new Set(linkCovers).size, 6, `total=${total}`);
  }
});

// F6, F8, F13: signed-in home aligns section to 精选推荐 (with daily:categories
// morePage), removes duplicate recommendations link, shortens copy, and
// excludes ALL 12 displayed playlist covers (including #7–#12) from quick-link
// cover selection.
test("F6/F8/F13: signed-in home uses 精选推荐, omits duplicate recommendations link, and deduplicates covers against all 12 playlists", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-20T04:30:00Z"));
  const buildSignedInHome = async ({ includeArtistCard }) => {
    const personalized = Array.from({ length: 14 }, (_, i) => ({
      id: 6725424330 + i,
      name: `推荐歌单 ${i + 1}`,
      picUrl: `http://p1.music.126.net/rcmd-${i + 1}.jpg`,
    }));
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("/api/v3/discovery/recommend/songs")) {
        return response({
          code: 200,
          data: {
            dailySongs: [{
              ...song(100),
              al: { id: 100, name: "Hero", picUrl: "http://p1.music.126.net/hero.jpg" },
            }],
          },
        });
      }
      if (url.includes("/api/v1/discovery/recommend/resource")) {
        return response({
          code: 200,
          recommend: [
            { id: 3136952023, name: "私人雷达", picUrl: "http://p1.music.126.net/radar.jpg" },
            ...personalized,
          ],
        });
      }
      if (url.includes("/api/batch")) {
        const placeholder = "http://p2.music.126.net/obj/wo3DlcOGw6DClTvDisK1/emptyPlaylist.png";
        const items = [
          { moduleType: "daily_song_rec", title: "今日日推", coverUrl: "http://p1.music.126.net/daily-card.jpg" },
          {
            moduleType: "radar",
            title: "今日雷达",
            // Verify emptyPlaylist.png on radar card is stripped and replaced from clean pool.
            coverUrl: includeArtistCard ? "http://p1.music.126.net/radar-card.jpg" : placeholder,
          },
          { moduleType: "fm", title: "Placeholder Spare", coverUrl: placeholder },
          // Deliberately put duplicates of playlists #7-#12 ahead of clean spares.
          ...Array.from({ length: 6 }, (_, i) => ({
            moduleType: "fm",
            title: `Dup ${i + 7}`,
            coverUrl: `http://p1.music.126.net/rcmd-${i + 7}.jpg`,
          })),
          ...Array.from({ length: 6 }, (_, i) => ({
            moduleType: "user_like",
            title: `Clean ${i + 1}`,
            coverUrl: `http://p1.music.126.net/clean-${i + 1}.jpg`,
          })),
        ];
        if (includeArtistCard) {
          items.splice(2, 0, {
            moduleType: "artist_playlist",
            resourceId: "777888",
            coverText: "歌手精选",
            title: "专属 Mili 精选",
            coverUrl: "http://p1.music.126.net/artist-card.jpg",
          });
        }
        return response({
          code: 200,
          "/api/pc/daily/rcmd/block": { code: 200, data: { items } },
          "/api/homepage/block/page": { code: 200, data: { blocks: [] } },
          "/api/pc/customize/block/page": { code: 200, data: { blocks: [] } },
          "/api/pc/recent/listen/list": { code: 200, data: { resources: [] } },
        });
      }
      if (url.includes("/eapi/")) {
        const { path } = decode(init.body);
        assert.equal(path, "/api/v3/song/detail");
        return response({
          code: 200,
          songs: [{ ...song(100), al: { id: 100, name: "Hero", picUrl: "http://p1.music.126.net/hero.jpg" } }],
          privileges: [fullPrivilege(100)],
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }, signedInSession());
    return plugin.home();
  };

  for (const includeArtistCard of [true, false]) {
    const page = await buildSignedInHome({ includeArtistCard });
    assert.equal(page.sections[0].title, "每日推荐");
    const heroCover = page.sections[0].tracks[0].album.imageUrl;

    const entries = page.sections[1];
    assert.equal(entries.title, "精选推荐");
    assert.equal(entries.morePage, "daily:categories");
    assert.equal(entries.links.length, 6);
    assert.deepEqual(entries.links.map((l) => l.page), includeArtistCard
      ? ["radar", "playlist:777888", "daily:categories", "record:week", "record:all", "cloud:0"]
      : ["radar", "daily:categories", "record:week", "record:all", "cloud:0", "charts"]);
    assert.equal(entries.links.some((l) => l.page === "recommendations"), false);
    const catLink = entries.links.find((l) => l.page === "daily:categories");
    assert.equal(catLink.subtitle, "按风格和场景听");
    assert.equal(entries.links.find((l) => l.page === "record:week").title, "本周排行");
    assert.equal(entries.links.find((l) => l.page === "record:all").title, "总排行");

    const rcmd = page.sections[2];
    assert.equal(rcmd.title, "推荐歌单");
    assert.equal(rcmd.morePage, "recommendations");
    assert.equal(rcmd.playlists.length, 12);

    const linkCovers = entries.links.map((l) => l.imageUrl);
    const shownPlaylistCovers = new Set(rcmd.playlists.slice(0, 12).map((p) => p.imageUrl));
    assert.ok(linkCovers.every((cover) => cover && !cover.includes("emptyPlaylist.png")));
    assert.equal(new Set(linkCovers).size, 6);
    assert.equal(linkCovers.includes(heroCover), false);
    assert.ok(linkCovers.every((cover) => !shownPlaylistCovers.has(cover)));
  }

  // Fallback signed-in home when daily and recommend/resource fail transiently.
  const { plugin: fallbackPlugin } = await setup(async (url) => {
    if (url.includes("/api/v3/discovery/recommend/songs")) return { ok: false, status: 500 };
    if (url.includes("/api/v1/discovery/recommend/resource")) return { ok: false, status: 500 };
    if (url.includes("/api/batch")) {
      return response({
        code: 200,
        "/api/homepage/block/page": {
          code: 200,
          data: {
            blocks: [{
              blockCode: "HOMEPAGE_BLOCK_PLAYLIST_RCMD",
              creatives: Array.from({ length: 14 }, (_, i) => ({
                uiElement: {
                  mainTitle: { title: `备选歌单 ${i + 1}` },
                  image: { imageUrl: `http://p1.music.126.net/fb-${i + 1}.jpg` },
                },
                resources: [{ resourceId: String(5239031400 + i) }],
              })),
            }],
          },
        },
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [
              { moduleType: "daily_song_rec", title: "今日日推", coverUrl: "http://p1.music.126.net/fb-daily.jpg" },
              { moduleType: "radar", title: "今日雷达", coverUrl: "http://p1.music.126.net/fb-radar.jpg" },
              ...Array.from({ length: 6 }, (_, i) => ({
                moduleType: "fm",
                title: `Dup FB ${i + 7}`,
                coverUrl: `http://p1.music.126.net/fb-${i + 7}.jpg`,
              })),
              ...Array.from({ length: 6 }, (_, i) => ({
                moduleType: "user_like",
                title: `Clean FB ${i + 1}`,
                coverUrl: `http://p1.music.126.net/fb-clean-${i + 1}.jpg`,
              })),
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const fallbackPage = await fallbackPlugin.home();
  const fallbackEntries = fallbackPage.sections[0];
  assert.equal(fallbackEntries.title, "精选推荐");
  assert.equal(fallbackEntries.morePage, "daily:categories");
  assert.equal(fallbackEntries.links.length, 6);
  assert.deepEqual(fallbackEntries.links.map((l) => l.page), [
    "daily",
    "radar",
    "daily:categories",
    "record:week",
    "record:all",
    "cloud:0",
  ]);
  assert.equal(fallbackEntries.links.some((l) => l.page === "recommendations"), false);
  assert.equal(fallbackEntries.links[2].subtitle, "按风格和场景听");
  assert.equal(fallbackEntries.links[3].title, "本周排行");
  assert.equal(fallbackEntries.links[4].title, "总排行");

  const fallbackRcmd = fallbackPage.sections.find((s) => s.title === "推荐歌单");
  assert.equal(fallbackRcmd.playlists.length, 12);
  const fallbackLinkCovers = fallbackEntries.links.map((l) => l.imageUrl);
  const fallbackShownCovers = new Set(fallbackRcmd.playlists.slice(0, 12).map((p) => p.imageUrl));
  assert.ok(fallbackLinkCovers.every(Boolean));
  assert.equal(new Set(fallbackLinkCovers).size, 6);
  assert.ok(fallbackLinkCovers.every((cover) => !fallbackShownCovers.has(cover)));
});

// Webplayer alignment: signed-in home sends web3 headers on /api/batch and maps
// official 精选推荐 cards (radar, artist pick, style daily mixes, mood & trend
// playlists, and style demote fallbacks) directly with genuine official covers,
// deduplicating featured playlists from 推荐歌单 and reserving official tag
// covers for daily:categories.
test("signed-in home aligns 精选推荐 with official NetEase web3 featured cards and reserves official category covers", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-20T04:30:00Z"));
  let seenBatchHeaders = null;
  let fetchCount = 0;
  const { plugin } = await setup(async (url, init) => {
    fetchCount++;
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/v3/discovery/recommend/songs")) {
      return response({
        code: 200,
        data: {
          dailySongs: [{
            ...song(100),
            al: { id: 100, name: "Hero", picUrl: "http://p1.music.126.net/hero-daily.jpg" },
          }],
        },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({
        code: 200,
        recommend: [
          { id: 3136952023, name: "私人雷达", picUrl: "http://p1.music.126.net/radar-rcmd.jpg" },
          // Deliberately include the featured artist playlist so we verify deduplication out of 推荐歌单.
          { id: 8873757468, name: "听·やなぎなぎ", picUrl: "http://p1.music.126.net/yanagi.jpg" },
          ...Array.from({ length: 14 }, (_, i) => ({
            id: 6725424330 + i,
            name: `推荐歌单 ${i + 1}`,
            picUrl: `http://p1.music.126.net/rcmd-${i + 1}.jpg`,
          })),
        ],
      });
    }
    if (url.includes("/api/batch")) {
      seenBatchHeaders = init.headers;
      return response({
        code: 200,
        "/api/pc/customize/block/page": {
          code: 200,
          data: {
            blocks: [{
              code: "CUSTOMIZE_PLAYLIST_MGC",
              uiElement: { mainTitle: { title: "雷达歌单" } },
              creatives: [
                {
                  uiElement: { mainTitle: { title: "新热趋势" }, image: { imageUrl: "http://p1.music.126.net/trend.jpg" } },
                  resources: [{ resourceId: "5300458264" }],
                },
                {
                  uiElement: { mainTitle: { title: "日系私人雷达" }, image: { imageUrl: "http://p1.music.126.net/jp-radar.jpg" } },
                  resources: [{ resourceId: "2829896389" }],
                },
              ],
            }],
          },
        },
        "/api/homepage/block/page": { code: 200, data: { blocks: [] } },
        "/api/pc/recent/listen/list": { code: 200, data: { resources: [] } },
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [
              { moduleType: "daily_song_rec", resourceType: "dailySongs", subResourceType: "dailySong", coverText: "20", title: "每日推荐 | 从「生命線」听起", coverUrl: "http://p1.music.126.net/hero-daily.jpg" },
              { moduleType: "artist_playlist", resourceType: "playList", resourceId: "8873757468", coverText: "听·やなぎなぎ", title: "听やなぎなぎ热门精选", coverUrl: "http://p1.music.126.net/yanagi.jpg" },
              { moduleType: "radar", resourceType: "playList", resourceId: "3136952023", coverText: "私人雷达", title: "今天《だんご大家族》爱不释耳", coverUrl: "http://p1.music.126.net/radar-official.jpg" },
              { moduleType: "user_like", resourceType: "star", coverText: "心动模式", title: "红心推荐", coverUrl: "http://p1.music.126.net/heart.jpg" },
              { moduleType: "fm", resourceType: "fm", coverText: "私人漫游", title: "畅游", coverUrl: "http://p1.music.126.net/fm.jpg" },
              { moduleType: "song_fm", resourceType: "similarSong", resourceId: "[\"1\"]", coverText: "相似歌曲", title: "第六感", coverUrl: "http://p1.music.126.net/sim-song.jpg" },
              { moduleType: "artist_fm", resourceType: "similarArtist", resourceId: "[\"2\"]", coverText: "相似艺人", title: "鎖那", coverUrl: "http://p1.music.126.net/sim-artist.jpg" },
              {
                moduleType: "tag_daily_rec",
                resourceType: "dailySongs",
                subResourceType: "style_dailySong",
                coverText: "二次元日推",
                title: "此処に棘と死を、永遠の終わりに",
                targetUrl: "orpheus://songrcmd?tab=style&source=homepage&categoryId=1000&tagId=10015&songId=2137413650",
                coverUrl: "http://p1.music.126.net/acg-official.jpg",
              },
              { moduleType: "mood", resourceType: "playList", resourceId: "8448089511", coverText: "音乐旅行", title: "音乐旅行 ｜ 快乐与感受同行", coverUrl: "http://p1.music.126.net/mood-travel.jpg" },
              { moduleType: "new_song_album", resourceType: "playList", resourceId: "5300458264", coverText: "新热趋势", title: "HIMEHINA新歌快递请查收", coverUrl: "http://p1.music.126.net/trend.jpg" },
            ],
            extInfo: {
              pcRcmdDemoteItems: [
                { resourceType: "dailySongs", subResourceType: "dailySong", coverText: "29", title: "忽略主日推", coverUrl: "http://p1.music.126.net/ignored.jpg" },
                // Duplicate tagId 10015 (omitting categoryId + different coverText/coverUrl)
                // must neither duplicate the home card nor overwrite 10015's primary official cover.
                {
                  resourceType: "dailySongs",
                  subResourceType: "style_dailySong",
                  coverText: "动漫日推重复",
                  title: "不应覆盖二次元日推",
                  coverUrl: "http://p1.music.126.net/acg-stale-override.jpg",
                  extData: { tagId: 10015 },
                },
                {
                  resourceType: "dailySongs",
                  subResourceType: "style_dailySong",
                  coverText: "欧美流行日推",
                  title: "每日欧美流行推荐",
                  coverUrl: "http://p1.music.126.net/hero-daily.jpg",
                  extData: { tagId: 10002, categoryId: 1000 },
                },
                {
                  resourceType: "dailySongs",
                  subResourceType: "style_dailySong",
                  coverText: "民谣日推",
                  title: "每日民谣推荐",
                  coverUrl: "http://p1.music.126.net/folk-official.jpg",
                  extData: { tagId: 10010, categoryId: 1000 },
                },
              ],
            },
          },
        },
      });
    }
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: {
          categorys: [{
            categoryId: 1000,
            categoryName: "曲风",
            tagVOList: [
              { tagId: 10001, tagName: "华语流行" },
              { tagId: 10015, tagName: "二次元" },
              { tagId: 10010, tagName: "民谣" },
            ],
          }],
        },
      });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({
        code: 200,
        result: Array.from({ length: 10 }, (_, i) => ({
          id: 950 + i,
          name: `精选合集 ${i}`,
          picUrl: `http://p1.music.126.net/pool-${i}.jpg`,
        })),
      });
    }
    if (url.includes("/eapi/")) {
      const { path } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return response({
        code: 200,
        songs: [{ ...song(100), al: { id: 100, name: "Hero", picUrl: "http://p1.music.126.net/hero-daily.jpg" } }],
        privileges: [fullPrivilege(100)],
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const page = await plugin.home();
  assert.equal(fetchCount, 4);
  assert.equal(seenBatchHeaders["x-music-web-os"], "web3");
  assert.equal(seenBatchHeaders["Nm-GCore-Status"], "1");

  const featured = page.sections[1];
  assert.equal(featured.title, "精选推荐");
  assert.equal(featured.morePage, "daily:categories");
  assert.deepEqual(featured.links.map((l) => [l.title, l.page, new URL(l.imageUrl).pathname]), [
    ["私人雷达", "radar", "/radar-official.jpg"],
    ["听·やなぎなぎ", "playlist:8873757468", "/yanagi.jpg"],
    ["二次元日推", "daily:tag:10015:1000", "/acg-official.jpg"],
    ["音乐旅行", "playlist:8448089511", "/mood-travel.jpg"],
    ["新热趋势", "playlist:5300458264", "/trend.jpg"],
    ["民谣日推", "daily:tag:10010:1000", "/folk-official.jpg"],
  ]);
  assert.equal(featured.links[3].subtitle, "快乐与感受同行");

  const rcmd = page.sections[2];
  assert.equal(rcmd.playlists.length, 12);
  assert.equal(rcmd.playlists.some((p) => p.id === "8873757468"), false);
  const radar = page.sections[3];
  assert.deepEqual(radar.playlists.map((p) => p.id), ["2829896389"]);

  // Opening daily:categories reuses the reserved official covers for 10015 & 10010
  // without letting earlier tags steal them even under small-pool exhaustion.
  const categories = await plugin.browse({ page: "daily:categories" });
  const catLinks = categories.sections[0].links;
  assert.equal(new URL(catLinks.find((l) => l.title === "二次元").imageUrl).pathname, "/acg-official.jpg");
  assert.equal(new URL(catLinks.find((l) => l.title === "民谣").imageUrl).pathname, "/folk-official.jpg");
  assert.notEqual(new URL(catLinks.find((l) => l.title === "华语流行").imageUrl).pathname, "/acg-official.jpg");
  assert.notEqual(new URL(catLinks.find((l) => l.title === "华语流行").imageUrl).pathname, "/folk-official.jpg");

  // Also test small-pool exhaustion where only 1 non-reserved cover exists ahead of
  // two reserved official tags: earlier non-official tags must cycle the non-reserved
  // cover instead of stealing an unclaimed official cover.
  const { plugin: tight } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 9, nickname: "Tight" } });
    if (url.includes("/api/v3/discovery/recommend/songs")) return response({ code: 200, data: { dailySongs: [song(100)] } });
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({ code: 200, recommend: [{ id: 11, name: "唯一通用封面", picUrl: "http://p1.music.126.net/only-common.jpg" }] });
    }
    if (url.includes("/api/batch")) {
      return response({
        code: 200,
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [
              { moduleType: "tag_daily_rec", resourceType: "dailySongs", subResourceType: "style_dailySong", coverText: "二次元日推", title: "ACG", extData: { tagId: 10015, categoryId: 1000 }, coverUrl: "http://p1.music.126.net/tight-acg.jpg" },
              { moduleType: "tag_daily_rec", resourceType: "dailySongs", subResourceType: "style_dailySong", coverText: "民谣日推", title: "Folk", extData: { tagId: 10010, categoryId: 1000 }, coverUrl: "http://p1.music.126.net/tight-folk.jpg" },
            ],
          },
        },
      });
    }
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: {
          categorys: [{
            categoryId: 1000,
            categoryName: "曲风",
            tagVOList: [
              { tagId: 10001, tagName: "华语流行" },
              { tagId: 10003, tagName: "说唱" },
              { tagId: 10015, tagName: "二次元" },
              { tagId: 10010, tagName: "民谣" },
            ],
          }],
        },
      });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({ code: 200, result: [] });
    }
    if (url.includes("/eapi/")) {
      const { path } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse([100]);
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession("synthetic-tight", "9", "Tight"));

  await tight.home();
  const tightCats = await tight.browse({ page: "daily:categories" });
  const tightLinks = tightCats.sections[0].links;
  assert.equal(new URL(tightLinks.find((l) => l.title === "二次元").imageUrl).pathname, "/tight-acg.jpg");
  assert.equal(new URL(tightLinks.find((l) => l.title === "民谣").imageUrl).pathname, "/tight-folk.jpg");
  assert.notEqual(new URL(tightLinks.find((l) => l.title === "华语流行").imageUrl).pathname, "/tight-acg.jpg");
  assert.notEqual(new URL(tightLinks.find((l) => l.title === "说唱").imageUrl).pathname, "/tight-folk.jpg");

  // signOut clears official covers so a subsequent sign-in doesn't inherit stale covers.
  tight.signOut();
  await assert.rejects(tight.browse({ page: "daily:categories" }), { code: "signIn" });
});

// Daily refresh edition awareness: NetEase refreshes daily recommendations at
// 06:00 UTC+8. Before 06:00 (or whenever server dayOfMonth is still yesterday),
// label the Hero card and daily page honestly as yesterday's edition and expire
// the home cache cleanly at 00:00 and 06:00 UTC+8 boundaries.
test("daily recommendation reflects 06:00 UTC+8 refresh window, server dayOfMonth priority, and boundary cache expiry", async (t) => {
  let nowMs = Date.parse("2026-12-20T18:15:00Z"); // 2026-12-21 02:15 UTC+8
  t.mock.method(Date, "now", () => nowMs);
  let serverDay = null;
  let dailyFails = false;
  let homeCalls = 0;

  const createPlugin = () => setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("/api/v3/discovery/recommend/songs")) {
      homeCalls++;
      if (dailyFails) return { ok: false, status: 500 };
      return response({ code: 200, data: { dailySongs: [song(100)] } });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({ code: 200, recommend: [{ id: 500, name: "Rcmd", picUrl: "http://p1.music.126.net/r.jpg" }] });
    }
    if (url.includes("/api/batch")) {
      return response({
        code: 200,
        "/api/pc/daily/rcmd/block": {
          code: 200,
          data: {
            items: [{
              moduleType: "daily_song_rec",
              title: "每日推荐 | 从「生命線」听起",
              coverUrl: "http://p1.music.126.net/d.jpg",
              ...(serverDay != null ? { extData: { dayOfMonth: String(serverDay) } } : {}),
            }],
          },
        },
      });
    }
    if (url.includes("/eapi/")) {
      const { path } = decode(init.body);
      assert.equal(path, "/api/v3/song/detail");
      return makeDetailResponse([100]);
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  // 1. 02:15 UTC+8 without server dayOfMonth -> yesterday (12月20日).
  {
    const { plugin } = await createPlugin();
    const homePage = await plugin.home();
    assert.equal(homePage.sections[0].title, "昨日推荐");
    assert.equal(homePage.sections[0].pageTitle, "每日推荐 · 12月20日");
    assert.equal(homePage.sections[0].subtitle, "当前仍为昨日（12月20日）推荐 · 每日 6:00 更新");

    const dailyPage = await plugin.browse({ page: "daily" });
    assert.equal(dailyPage.title, "每日推荐 · 12月20日");
    assert.equal(dailyPage.subtitle, "当前仍为昨日（12月20日）推荐 · 每日 6:00 更新");
  }

  // 2. Cross-year boundary: 2027-01-01 01:30 UTC+8 with serverDay=31 -> 12月31日.
  {
    nowMs = Date.parse("2026-12-31T17:30:00Z"); // 2027-01-01 01:30 UTC+8
    serverDay = 31;
    const { plugin } = await createPlugin();
    const homePage = await plugin.home();
    assert.equal(homePage.sections[0].title, "昨日推荐");
    assert.equal(homePage.sections[0].pageTitle, "每日推荐 · 12月31日");
    assert.equal(homePage.sections[0].subtitle, "当前仍为昨日（12月31日）推荐 · 每日 6:00 更新");
  }

  // 3. Delayed server refresh at 06:02 UTC+8 (serverDay=20 on Dec 21) trusts server.
  {
    nowMs = Date.parse("2026-12-20T22:02:00Z"); // 2026-12-21 06:02 UTC+8
    serverDay = 20;
    const { plugin } = await createPlugin();
    const homePage = await plugin.home();
    assert.equal(homePage.sections[0].title, "昨日推荐");
    assert.equal(homePage.sections[0].pageTitle, "每日推荐 · 12月20日");
    const dailyPage = await plugin.browse({ page: "daily" });
    assert.equal(dailyPage.title, "每日推荐 · 12月20日");
  }

  // 4. Early server refresh at 05:57 UTC+8 (serverDay=21 on Dec 21) trusts server.
  {
    nowMs = Date.parse("2026-12-20T21:57:00Z"); // 2026-12-21 05:57 UTC+8
    serverDay = 21;
    const { plugin } = await createPlugin();
    const homePage = await plugin.home();
    assert.equal(homePage.sections[0].title, "每日推荐");
    assert.equal(homePage.sections[0].pageTitle, "每日推荐");
    assert.equal(homePage.sections[0].subtitle, "每日 6:00 更新 · 从「生命線」听起");
  }

  // 5. Home cache expires cleanly at 06:00 UTC+8 boundary (after 20s, not 60s).
  {
    homeCalls = 0;
    serverDay = 20;
    nowMs = Date.parse("2026-12-20T21:59:45Z"); // 2026-12-21 05:59:45 UTC+8
    const { plugin } = await createPlugin();
    const beforeSix = await plugin.home();
    assert.equal(beforeSix.sections[0].title, "昨日推荐");
    assert.equal(homeCalls, 1);

    nowMs = Date.parse("2026-12-20T22:00:05Z"); // 2026-12-21 06:00:05 UTC+8 (+20s)
    serverDay = 21;
    const afterSix = await plugin.home();
    assert.equal(homeCalls, 2);
    assert.equal(afterSix.sections[0].title, "每日推荐");
  }

  // 6. Home cache expires cleanly at 00:00 UTC+8 midnight boundary (+20s).
  {
    homeCalls = 0;
    serverDay = 20;
    nowMs = Date.parse("2026-12-20T15:59:45Z"); // 2026-12-20 23:59:45 UTC+8
    const { plugin } = await createPlugin();
    const beforeMidnight = await plugin.home();
    assert.equal(beforeMidnight.sections[0].title, "每日推荐");
    assert.equal(homeCalls, 1);

    nowMs = Date.parse("2026-12-20T16:00:05Z"); // 2026-12-21 00:00:05 UTC+8 (+20s)
    const afterMidnight = await plugin.home();
    assert.equal(homeCalls, 2);
    assert.equal(afterMidnight.sections[0].title, "昨日推荐");
  }

  // 7. Fallback daily link card at 02:15 UTC+8 when dailySongs fails transiently.
  {
    dailyFails = true;
    serverDay = 20;
    nowMs = Date.parse("2026-12-20T18:15:00Z"); // 2026-12-21 02:15 UTC+8
    const { plugin } = await createPlugin();
    const fallbackHome = await plugin.home();
    assert.equal(fallbackHome.sections[0].links[0].page, "daily");
    assert.equal(fallbackHome.sections[0].links[0].title, "昨日推荐");
    assert.equal(fallbackHome.sections[0].links[0].subtitle, "当前仍为昨日（12月20日）推荐 · 每日 6:00 更新");
  }
});

// F7: daily:categories matches playlist covers semantically instead of taking
// covers sequentially, never uses emptyPlaylist.png, and keeps covers unique.
test("F7: daily:categories assigns semantic covers, filters emptyPlaylist.png, and keeps covers unique", async () => {
  const placeholder = "http://p2.music.126.net/obj/wo3DlcOGw6DClTvDisK1/emptyPlaylist.png";
  const richPool = [
    { id: 900, name: "空白占位歌单", picUrl: placeholder },
    { id: 901, name: "电子合成器浪潮", picUrl: "http://p1.music.126.net/synthwave.jpg" },
    { id: 902, name: "华语民谣木吉他精选", picUrl: "http://p1.music.126.net/folk.jpg" },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: 910 + i,
      name: `精选合集 ${i + 1}`,
      picUrl: `http://p1.music.126.net/misc-${i + 1}.jpg`,
    })),
  ];
  const tags = [
    { tagId: 10010, tagName: "民谣" },
    { tagId: 10004, tagName: "电音" },
    { tagId: 10001, tagName: "轻音乐" },
    { tagId: 10002, tagName: "古典" },
    { tagId: 10003, tagName: "说唱" },
    { tagId: 10005, tagName: "爵士" },
    { tagId: 10006, tagName: "金属" },
    { tagId: 10007, tagName: "蓝调" },
  ];
  const { plugin } = await setup(async (url) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: { categorys: [{ categoryId: 1000, categoryName: "曲风", tagVOList: tags }] },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({ code: 200, recommend: richPool });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({ code: 200, result: richPool });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const page = await plugin.browse({ page: "daily:categories" });
  const links = page.sections[0].links;
  assert.equal(links.length, tags.length);
  assert.equal(new URL(links.find((l) => l.title === "民谣").imageUrl).pathname, "/folk.jpg");
  assert.equal(new URL(links.find((l) => l.title === "电音").imageUrl).pathname, "/synthwave.jpg");
  assert.ok(links.every((l) => l.imageUrl && !l.imageUrl.includes("emptyPlaylist.png")));
  assert.equal(new Set(links.map((l) => l.imageUrl)).size, tags.length);

  // Even when upstream only returns emptyPlaylist.png placeholders, never emit them.
  const onlyPlaceholder = [{ id: 999, name: "华语民谣", picUrl: placeholder }];
  const { plugin: sparse } = await setup(async (url) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.includes("/api/homepage/daily/song/config/get")) {
      return response({
        code: 200,
        data: { categorys: [{ categoryId: 1000, categoryName: "曲风", tagVOList: tags.slice(0, 2) }] },
      });
    }
    if (url.includes("/api/v1/discovery/recommend/resource")) {
      return response({ code: 200, recommend: onlyPlaceholder });
    }
    if (url.includes("/api/personalized/playlist")) {
      return response({ code: 200, result: onlyPlaceholder });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  const sparsePage = await sparse.browse({ page: "daily:categories" });
  for (const link of sparsePage.sections[0].links) {
    assert.ok(!String(link.imageUrl || "").includes("emptyPlaylist.png"));
  }
});

// F9: savePlaylist must invalidate cached charts so subscribe/unsubscribe
// state updates immediately on reopen.
test("F9: savePlaylist invalidates cached charts page for both subscribe and unsubscribe", async () => {
  let saved = false;
  let chartCalls = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.endsWith("/api/toplist/detail/v2")) return response({ code: 200, data: [] });
    if (url.endsWith("/api/toplist/detail")) {
      chartCalls++;
      return response({
        code: 200,
        list: [{ id: 19723756, name: "飙升榜", ToplistType: "S", subscribed: saved }],
      });
    }
    if (url.includes("/eapi/")) {
      const { path } = decode(init.body);
      if (path === "/api/playlist/subscribe") { saved = true; return response({ code: 200 }); }
      if (path === "/api/playlist/unsubscribe") { saved = false; return response({ code: 200 }); }
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession());

  assert.equal((await plugin.browse({ page: "charts" })).sections[0].playlists[0].saved, false);
  assert.equal(chartCalls, 1);

  await plugin.savePlaylist({ id: "19723756", on: true });
  assert.equal((await plugin.browse({ page: "charts" })).sections[0].playlists[0].saved, true);
  assert.equal(chartCalls, 2);

  await plugin.savePlaylist({ id: "19723756", on: false });
  assert.equal((await plugin.browse({ page: "charts" })).sections[0].playlists[0].saved, false);
  assert.equal(chartCalls, 3);
});

// F9: all user write operations invalidate the active session's page cache
// without clearing another session's cache entry.
test("F9: saveAlbum, followArtist, like, and movePlaylistTrack invalidate active session cache without clearing another session's cache", async () => {
  let chartCalls = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    }
    if (url.endsWith("/api/toplist/detail/v2")) return response({ code: 200, data: [] });
    if (url.endsWith("/api/toplist/detail")) {
      chartCalls++;
      return response({ code: 200, list: [{ id: 19723756, name: "飙升榜", ToplistType: "S" }] });
    }
    if (url.includes("/api/v6/playlist/detail")) {
      return response({
        code: 200,
        playlist: { id: 9, name: "List", creator: { userId: 8 }, trackCount: 3, trackIds: [{ id: 10 }, { id: 20 }, { id: 30 }] },
      });
    }
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      if (path === "/api/v3/song/detail") return makeDetailResponse(JSON.parse(data.c).map((x) => x.id));
      if (["/api/album/sub", "/api/artist/sub", "/api/radio/like", "/api/playlist/manipulate/tracks"].includes(path)) {
        return response({ code: 200 });
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession("synthetic-a", "8", "Fixture"));

  await plugin.playlist({ id: "9" });
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 1);

  await plugin.saveAlbum({ id: "101", on: true });
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 2, "saveAlbum must invalidate charts cache");

  await plugin.followArtist({ id: "5", on: true });
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 3, "followArtist must invalidate charts cache");

  await plugin.like({ id: "10", on: true });
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 4, "like must invalidate charts cache");

  await plugin.movePlaylistTrack({ id: "9", from: 2, to: 0 });
  await plugin.browse({ page: "charts" });
  assert.equal(chartCalls, 5, "movePlaylistTrack must invalidate charts cache");

  // Session isolation: a stale in-flight write from session A must never wipe session B's cache.
  let releaseStale;
  let staleStarted;
  const started = new Promise((resolve) => { staleStarted = resolve; });
  const gate = new Promise((resolve) => { releaseStale = resolve; });
  let squareCalls = 0;
  const { plugin: isolated } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) return response({ code: 803 }, ["MUSIC_U=synthetic-b; Path=/"]);
    if (url.includes("account/get")) {
      const isB = init.headers?.Cookie?.includes("synthetic-b");
      return response({ code: 200, profile: { userId: isB ? 2 : 1, nickname: isB ? "User B" : "User A" } });
    }
    if (url.includes("/api/playlist/highquality/tags")) {
      squareCalls++;
      return response({ code: 200, tags: [] });
    }
    if (url.includes("/api/playlist/highquality/list")) {
      return response({ code: 200, more: false, playlists: [] });
    }
    if (url.includes("/eapi/")) {
      const { path } = decode(init.body);
      if (path === "/api/album/sub") {
        staleStarted();
        await gate;
        return response({ code: 200 });
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  }, signedInSession("synthetic-a", "1", "User A"));

  await isolated.browse({ page: "square" });
  assert.equal(squareCalls, 1);
  const staleWrite = isolated.saveAlbum({ id: "101", on: true });
  await started;
  assert.equal((await isolated.signIn()).id, "2");
  await isolated.browse({ page: "square" });
  assert.equal(squareCalls, 2);

  releaseStale();
  await assert.rejects(staleWrite, /账号状态已改变/);
  await isolated.browse({ page: "square" });
  assert.equal(squareCalls, 2, "session A's stale write must not invalidate session B's cached square page");
});

// F10: a transient offline failure when hydrating station covers must not lock
// stations() into blank covers forever.
test("F10: stations retries cover hydration after an offline failure", async () => {
  let online = false;
  let calls = 0;
  const { plugin } = await setup(async (url) => {
    calls++;
    assert.ok(url.includes("/api/personalized/playlist"));
    if (!online) throw new Error("synthetic offline error");
    return response({
      code: 200,
      result: Array.from({ length: 12 }, (_, i) => ({
        id: 700 + i,
        name: `Station Cover ${i}`,
        picUrl: `http://p1.music.126.net/st-${i}.jpg`,
      })),
    });
  });

  const offlineStations = await plugin.stations();
  assert.equal(offlineStations.length, 10);
  assert.ok(offlineStations.every((s) => s.imageUrl === ""));
  assert.equal(calls, 1);

  online = true;
  const recoveredStations = await plugin.stations();
  assert.equal(recoveredStations.length, 10);
  assert.equal(calls, 2);
  assert.ok(recoveredStations.every((s) => s.imageUrl.startsWith("https://p1.music.126.net/")));
  assert.equal(new Set(recoveredStations.map((s) => s.imageUrl)).size, 10);
});

// F11: square:tag pagination must stop when upstream returns a stagnant,
// non-decreasing, or missing lasttime cursor even if more === true.
test("F11: square:tag pagination guards against stagnant or non-decreasing lasttime cursors", async () => {
  const playlistItem = { id: 88, name: "Pop List", coverImgUrl: "http://p1.music.126.net/pop.jpg" };
  for (const [label, page, more, lasttime, expected] of [
    ["same cursor", "square:tag:Pop:500", true, 500, ""],
    ["increasing cursor", "square:tag:Pop:500", true, 600, ""],
    ["missing zero cursor", "square:tag:Pop:500", true, 0, ""],
    ["decreasing cursor", "square:tag:Pop:500", true, 400, "square:tag:Pop:400"],
    ["first page positive cursor", "square:tag:Pop:0", true, 500, "square:tag:Pop:500"],
  ]) {
    const { plugin } = await setup(async (url) => {
      if (url.includes("/api/playlist/highquality/list")) {
        return response({ code: 200, more, lasttime, playlists: [playlistItem] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const result = await plugin.browse({ page });
    assert.equal(result.sections[0].morePage, expected, label);
  }
  const { plugin: badCursorPlugin } = await setup(async () => {
    throw new Error("should not fetch for malformed cursor");
  });
  await assert.rejects(
    badCursorPlugin.browse({ page: "square:tag:Pop:abc" }),
    { code: "unsupported" },
  );
});

// F12: when preferHires is enabled and lossless is requested, missing or trial
// Hi-Res responses automatically fall back to standard lossless FLAC.
test("F12: preferHires falls back from missing or trial hires to lossless, and rejects when both fail", async () => {
  for (const [label, hiresItem, losslessItem, expectedOk] of [
    [
      "404 hires falls back to lossless",
      { id: 42, code: 404, url: null },
      { id: 42, code: 200, url: "http://m1.music.126.net/lossless.flac", type: "flac", level: "lossless", size: 2048, freeTrialInfo: null },
      true,
    ],
    [
      "trial hires falls back to full lossless",
      { id: 42, code: 200, url: "https://m1.music.126.net/trial.flac", type: "flac", level: "hires", freeTrialInfo: { start: 0, end: 30 } },
      { id: 42, code: 200, url: "http://m1.music.126.net/lossless.flac", type: "flac", level: "lossless", size: 2048, freeTrialInfo: null },
      true,
    ],
    [
      "both missing URLs reject unavailable",
      { id: 42, code: 404, url: null },
      { id: 42, code: 404, url: null },
      false,
    ],
    [
      "both trials reject unavailable",
      { id: 42, code: 200, url: "https://m1.music.126.net/hires-trial.flac", type: "flac", level: "hires", freeTrialInfo: { start: 0, end: 30 } },
      { id: 42, code: 200, url: "https://m1.music.126.net/lossless-trial.flac", type: "flac", level: "lossless", freeTrialInfo: { start: 0, end: 30 } },
      false,
    ],
  ]) {
    const requestedLevels = [];
    const { plugin } = await setup(async (_url, init) => {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/enhance/player/url/v1", label);
      assert.equal(data.encodeType, "flac", label);
      requestedLevels.push(data.level);
      return response({
        code: 200,
        data: [data.level === "hires" ? hiresItem : losslessItem],
      });
    }, signedInSession(), { preferHires: "true" });

    if (expectedOk) {
      const audio = await plugin.stream({ id: "42", quality: "lossless" });
      assert.deepEqual(requestedLevels, ["hires", "lossless"], label);
      assert.equal(audio.url, "https://m1.music.126.net/lossless.flac", label);
      assert.equal(audio.type, "flac", label);
      assert.equal(audio.quality, "lossless", label);
    } else {
      await assert.rejects(plugin.stream({ id: "42", quality: "lossless" }), { code: "unavailable" }, label);
      assert.deepEqual(requestedLevels, ["hires", "lossless"], label);
    }
  }
});

// F12: risk-control (-460) and auth expiry (301) must retain existing retry /
// signIn behavior instead of silently downgrading from hires to lossless.
test("F12: preferHires does not fall back to lossless on -460 or 301", async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => (
    ms === 1000 ? (fn(), 0) : realSetTimeout(fn, ms, ...args)
  ));

  const riskLevels = [];
  const { plugin: riskPlugin } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    riskLevels.push(data.level);
    return response({ code: -460 });
  }, signedInSession(), { preferHires: "true" });
  await assert.rejects(riskPlugin.stream({ id: "42", quality: "lossless" }), { neteaseCode: -460 });
  assert.deepEqual(riskLevels, ["hires", "hires"]);

  const recoverLevels = [];
  const { plugin: recoverPlugin } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    recoverLevels.push(data.level);
    if (recoverLevels.length === 1) return response({ code: -460 });
    return response({
      code: 200,
      data: [{ id: 42, code: 200, url: "https://m1.music.126.net/hires.flac", type: "flac", level: "hires", freeTrialInfo: null }],
    });
  }, signedInSession(), { preferHires: "true" });
  const recovered = await recoverPlugin.stream({ id: "42", quality: "lossless" });
  assert.deepEqual(recoverLevels, ["hires", "hires"]);
  assert.equal(recovered.url, "https://m1.music.126.net/hires.flac");

  const authLevels = [];
  const { plugin: authPlugin, storage } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    authLevels.push(data.level);
    return response({ code: 301 });
  }, signedInSession(), { preferHires: "true" });
  await assert.rejects(authPlugin.stream({ id: "42", quality: "lossless" }), { code: "signIn" });
  assert.deepEqual(authLevels, ["hires"]);
  assert.equal(storage.has("session"), false);
});

test("charts prefer playable v2 categories, retain metadata and fill gaps from legacy", async () => {
  const chart = (id, name) => ({ id, name, targetType: "PLAYLIST", canPlay: true });
  const style = { ...chart(1, "欧美R&B榜"), coverUrl: "https://p2.music.126.net/style.jpg" };
  const seen = [];
  const { plugin } = await setup(async url => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/api/toplist/detail/v2") return response({ code: 200, data: [
      { categoryCode: "TOPPING", name: "榜单推荐", list: [style, chart(2, "潮流风向榜")] },
      { categoryCode: "MUSIC_STYLE", name: "曲风榜", list: [
        style, { ...chart(3, "外链"), targetType: "H5" }, { ...chart(4, "不可用"), canPlay: false },
        chart(5, "荣耀音乐热歌榜"), chart(0, "错误编号"), chart(1, "重复"),
      ] },
    ] });
    if (path === "/api/toplist/detail") return response({ code: 200, list: [
      { id: 1, name: "旧榜", subscribed: true, trackCount: 100, coverImgUrl: "https://p1.music.126.net/old.jpg" },
      { id: 3, name: "外链" }, { id: 4, name: "不可用" }, { id: 6, name: "网易云电音榜" },
    ] });
    throw new Error(url);
  });
  const [a, b] = await Promise.all([plugin.browse({ page: "charts" }), plugin.browse({ page: "charts" })]);
  assert.deepEqual(a, b);
  assert.deepEqual(seen.sort(), ["/api/toplist/detail", "/api/toplist/detail/v2"]);
  assert.deepEqual(a.sections.map(s => [s.title, s.playlists.map(p => p.id)]), [
    ["曲风榜", ["1"]], ["榜单推荐", ["2"]], ["更多榜单", ["6"]],
  ]);
  const first = a.sections[0].playlists[0];
  assert.equal(first.name, style.name);
  assert.match(first.imageUrl, /style\.jpg/);
  assert.equal(first.saved, true);
  assert.equal(first.trackCount, 100);
});

test("charts survive either endpoint failing but respect session expiration", async () => {
  for (const failed of ["legacy", "modern", "expired"]) {
    const { plugin, storage } = await setup(async url => {
      if (url.endsWith("/v2")) {
        if (failed === "modern") throw new Error("offline");
        return response({ code: 200, data: [{ name: "曲风榜", list: [
          { id: 1, name: "曲风", targetType: "PLAYLIST", canPlay: true },
        ] }] });
      }
      if (failed === "legacy") throw new Error("offline");
      if (failed === "expired") return response({ code: 301 });
      return response({ code: 200, list: [{ id: 2, name: "飙升榜" }] });
    }, signedInSession());
    const page = plugin.browse({ page: "charts" });
    if (failed === "expired") {
      await assert.rejects(page, { code: "signIn" });
      assert.equal(storage.has("session"), false);
    } else {
      assert.equal((await page).sections[0].playlists[0].id, failed === "modern" ? "2" : "1");
    }
  }
});

test("square retains every distinct category beyond the first 24", async () => {
  const tags = Array.from({ length: 33 }, (_, i) => ({ name: "分类" + i }));
  const { plugin } = await setup(async url => url.endsWith("/tags")
    ? response({ code: 200, tags: [...tags, null, tags[2]] })
    : response({ code: 200, playlists: [] }));
  const page = await plugin.browse({ page: "square" });
  assert.deepEqual(page.sections.find(s => s.links).links.map(l => l.title), tags.map(t => t.name));
});

const completeSong = id => ({ ...song(id), al: { ...song(id).al, picUrl: "https://p1.music.126.net/album.jpg" } });

test("daily reuses complete songs and updates earlier cached privileges without a detail request", async () => {
  let allowed = true;
  const { plugin } = await setup(async url => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    assert.ok(url.includes("/api/v3/discovery/recommend/songs"));
    return response({ code: 200, data: { dailySongs: [
      { ...completeSong(1), privilege: { id: 1, st: 0, pl: allowed ? 320000 : 0 } },
    ] } });
  }, signedInSession());
  const read = async () => (await plugin.browse({ page: "daily" })).sections[0].tracks[0];
  assert.equal((await read()).unavailable, false);
  allowed = false;
  assert.equal((await read()).unavailable, true);
});

test("playlist looks up only missing metadata or privileges and keeps order, restrictions and gaps", async () => {
  const batches = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/api/v6/playlist/detail")) return response({ code: 200, playlist: {
      id: 7, trackCount: 7, trackIds: [3, 1, 2, 4, 5, 6, 1].map(id => ({ id })),
      tracks: [completeSong(1), completeSong(2), completeSong(3), song(4), completeSong(5)],
    }, privileges: [fullPrivilege(3), { ...fullPrivilege(2), st: -1 }, { ...fullPrivilege(1), pl: 0 },
      fullPrivilege(4), { id: 5, st: 0 }] });
    const { path, data } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    batches.push(JSON.parse(data.c).map(item => item.id));
    return makeDetailResponse([4, 5]);
  });
  const list = await plugin.playlist({ id: "7" });
  assert.deepEqual(batches, [[4, 5, 6]]);
  assert.deepEqual(list.tracks.map(t => t.id), ["3", "1", "2", "4", "5", "6", "1"]);
  assert.deepEqual(list.tracks.map(t => t.unavailable), [false, true, true, false, false, true, true]);
});

test("rapid playlist moves preserve both edits and serialize removal on the same list", async () => {
  let order = [1, 2, 3, 4];
  const commits = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    if (url.includes("/api/v6/playlist/detail")) return response({ code: 200, playlist: {
      id: 8, trackCount: order.length, trackIds: order.map(id => ({ id })),
    } });
    const data = parseManipulateParams(url, init);
    const ids = JSON.parse(data.trackIds);
    await new Promise(resolve => setImmediate(resolve));
    order = data.op === "del" ? order.filter(id => !ids.includes(id)) : ids;
    commits.push(order);
    return response({ code: 200 });
  }, signedInSession());
  await Promise.all([
    plugin.movePlaylistTrack({ id: "8", from: 1, to: 0 }),
    plugin.movePlaylistTrack({ id: "8", from: 3, to: 2 }),
    plugin.removeFromPlaylist({ id: "8", trackIds: ["1"] }),
  ]);
  assert.deepEqual(commits, [[2, 1, 3, 4], [2, 1, 4, 3], [2, 4, 3]]);
});

test("a delayed like retry cannot undo a later unlike or block a different song", async () => {
  const calls = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    const { data } = decode(init.body);
    calls.push([data.trackId, data.like]);
    return response({ code: calls.length === 1 ? 405 : 200 });
  }, signedInSession());
  const first = plugin.like({ id: "1", on: true });
  await new Promise(resolve => setImmediate(resolve));
  const last = plugin.like({ id: "1", on: false });
  await plugin.like({ id: "2", on: true });
  await Promise.all([first, last]);
  assert.deepEqual(calls, [["1", "true"], ["2", "true"], ["1", "true"], ["1", "false"]]);
});

test("queued writes stop at logout and a failed operation does not poison the queue", async () => {
  let writes = 0;
  const { plugin } = await setup(async url => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    writes++;
    if (writes === 1) return response({ code: 500 });
    if (writes === 3) await plugin.signOut();
    return response({ code: 200 });
  }, signedInSession());
  const toggle = on => plugin.like({ id: "9", on });
  const a = await Promise.allSettled([toggle(true), toggle(false)]);
  assert.deepEqual(a.map(x => x.status), ["rejected", "fulfilled"]);
  const b = await Promise.allSettled([toggle(true), toggle(false)]);
  assert.deepEqual(b.map(x => x.status), ["rejected", "rejected"]);
  assert.equal(writes, 3);
});

test("concurrent profile and liked reads share work, and episode likes use the program ID", async () => {
  let accounts = 0, likes = 0;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) {
      accounts++;
      return response({ code: 200, profile: { userId: 8 } });
    }
    const { path } = decode(init.body);
    if (path === "/api/song/like/get") {
      likes++;
      return response({ code: 200, ids: [1] });
    }
    assert.ok(["/api/resource/like", "/api/resource/unlike"].includes(path));
    return response({ code: 200 });
  }, signedInSession());
  const id = "program:42:1";
  await plugin.likeEpisode({ id, on: true });
  assert.deepEqual(await plugin.isLiked({ ids: ["program:42"] }), { "program:42": true });
  assert.equal(likes, 0);
  await plugin.likeEpisode({ id, on: false });
  assert.equal((await plugin.isLiked({ ids: [id] }))[id], false);
  await plugin.likeEpisode({ id, on: true });
  const [, a, b] = await Promise.all([plugin.account(), plugin.isLiked({ ids: ["1", id] }), plugin.isLiked({ ids: ["2"] })]);
  assert.deepEqual(a, { "1": true, [id]: true });
  assert.deepEqual(b, { "2": false });
  assert.deepEqual([accounts, likes], [1, 1]);
  await plugin.signOut();
  assert.equal((await plugin.isLiked({ ids: [id] }))[id], false);
});

test("concurrent account reads persist once, unchanged responses do not write, and cookie renewal persists", async () => {
  for (const guest of [true, false]) {
    let requests = 0, writes = 0, renew = false;
    const { plugin, storage } = await setup(async url => {
      if (url.includes("account/get")) {
        requests++;
        return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      }
      return response({ code: 200, result: {} }, renew ? ["NMTID=new; Path=/"] : []);
    }, guest ? undefined : signedInSession());
    host.storage.set = (key, value) => { writes++; storage.set(key, structuredClone(value)); };
    host.storage.remove = key => { writes++; storage.delete(key); };
    await Promise.all([plugin.account(), plugin.account(), plugin.account()]);
    assert.equal(requests, guest ? 0 : 1);
    assert.equal(writes, guest ? 0 : 1);
    writes = 0;
    await plugin.suggest({ query: "music" });
    assert.equal(writes, 0);
    renew = true;
    await plugin.suggest({ query: "musical" });
    await plugin.suggest({ query: "musicals" });
    assert.equal(writes, guest ? 0 : 1);
    if (!guest) assert.equal(storage.get("session").cookies.NMTID, "new");
  }
});

test("liked pages do not return old tracks after a logout or unlike during detail loading", async () => {
  for (const logout of [true, false]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
      const { path } = decode(init.body);
      if (path === "/api/song/like/get") return response({ code: 200, ids: [1] });
      if (path === "/api/radio/like") return response({ code: 200 });
      assert.equal(path, "/api/v3/song/detail");
      const res = makeDetailResponse([1]);
      if (logout) res.headers.getSetCookie = () => { queueMicrotask(() => plugin.signOut()); return []; };
      else await plugin.like({ id: "1", on: false });
      return res;
    }, signedInSession());
    await assert.rejects(plugin.liked({}), logout ? /账号状态已改变/ : /喜欢状态已更新/);
  }
});

test("playlist permission denial preserves a valid login", async () => {
  const { plugin, storage } = await setup(async url => url.includes("account/get")
    ? response({ code: 200, profile: { userId: 8 } })
    : response({ code: 401 }), signedInSession());
  await assert.rejects(plugin.playlist({ id: "9" }), { code: "unavailable" });
  assert.equal(storage.has("session"), true);
  assert.equal((await plugin.account()).id, "8");
});

test("rapid subscriptions to one playlist keep the last choice", async () => {
  const actions = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8 } });
    const { path } = decode(init.body);
    if (path.endsWith("/subscribe")) await new Promise(resolve => setImmediate(resolve));
    actions.push(path);
    return response({ code: 200 });
  }, signedInSession());
  await Promise.all([true, false].map(on => plugin.savePlaylist({ id: "123", on })));
  assert.deepEqual(actions, ["/api/playlist/subscribe", "/api/playlist/unsubscribe"]);
});
