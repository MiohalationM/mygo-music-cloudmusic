# 网易云音乐 · MyGo Music 插件 (`cloudmusic`)

基于 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（`v0.1.15`，AGPL-3.0）继续完善的网易云音乐官方接口适配版插件，面向 [MyGo Music](https://github.com/egoist/mygo-music) `0.1.21` 及以上版本，无需额外服务。

本仓库完整保留了上游 Git 提交历史与 AGPL-3.0 署名；可独立合入的通用改进已回馈上游（[PR #36](https://github.com/sogud/mygo-music-netease/pull/36) 发现页个性化与去水印封面、[PR #37](https://github.com/sogud/mygo-music-netease/pull/37) 评论超 1000 条 `beforeTime` 游标翻页）。

插件使用独立 `id: "cloudmusic"`，可与原版 `netease` 插件共存，互不覆盖。

## 功能与适配清单

- **个性化发现页与精选歌单**：
  - 登录后「推荐歌单」对接 `/api/v1/discovery/recommend/resource`（自动去重私人雷达并保留推荐理由），异常时依次回退 `HOMEPAGE_BLOCK_PLAYLIST_RCMD` 与公开列表；
  - 通过单次 `/api/batch` 补齐 **雷达歌单**、**最近常听（歌单 + 专辑）**、**风格单曲推荐**、**红心相似单曲推荐**，以及每日推荐/私人雷达入口的真实动态封面与文案；
  - 新增 **分类日推**（按曲风、语种、情绪、场景）与侧栏 **精选歌单** 广场（`/api/playlist/highquality/tags` + `/api/playlist/highquality/list`）；
  - 自动清理网易云雷达/动态封面的 `imageView` + `watermark` 水印管道参数，还原纯净原版封面并支持宿主 `{size}y{size}` 按需缩略图。
- **收藏、关注与我的主页**：
  - 侧栏直达 **最近播放**（最近 100 首）、**收藏的专辑**（`savedAlbums`）、**关注的歌手**（`followed:artists`）与 **我的播客**；
  - 支持专辑收藏/取消收藏（`saveAlbum`，详情页回显 `saved`）、歌手关注/取消关注（`followArtist`，歌手页回显 `following`）、歌单收藏/取消收藏（`savePlaylist`）、播客订阅/取消订阅（`subscribeShow`）、播客单集点赞（`likeEpisode`）与主播主页跳转（`publisherPage`）；
  - 接入账号菜单 **我的主页**（`account().page = "me"`），自动为常用入口卡片配齐个人封面，并汇总展示关注的歌手、收藏的专辑与个人歌单。
- **私人漫游**：
  - 支持私人漫游、**心动模式**（`HEART`）、熟悉的歌、新发现，以及 6 个场景漫游（运动、专注、深夜 emo、通勤、助眠、放松，`SCENE_RCMD`），自动启用 MyGo Music 封面卡片网格。
- **搜索、歌单管理与播放**：
  - 补齐搜索框实时联想建议 `suggest()`；
  - 补齐歌单新建（`createPlaylist`）、重命名（`renamePlaylist`）、删除（`deletePlaylist`）、加歌/删歌与拖拽排序（`movePlaylistTrack`）；
  - 接入最近播放 `recent()` 与播放记录上报 `played()`；
  - 插件设置提供 **「无损音质优先请求 Hi-Res」** 开关（`preferHires`），不支持 Hi-Res 的歌曲自动回落标准无损；
  - 保留逐字歌词（`yrc`）与翻译、云盘、听歌排行、`-460` 重试等全部原有能力。
- **评论与红心**：
  - 修复评论翻页超过 1000 条时因接口 `offset <= 1000` 上限提前结束的问题，自动切换 `beforeTime` 游标续翻；
  - 支持评论点赞/取消点赞（`likeComment`）与发表评论（`postComment`）；
  - 将评论中的网易云 `[大哭]`、`[亲亲]`、`[哭哭]` 等文字表情码自动映射为原生 Emoji；
  - 为红心读写（`like` / `likedIDs`）增加 `-460 / 460 / 405` 退避重试。

## 安装和使用

1. **插件市场 / 一键安装**：
   - 在 MyGo Music → **插件** 页面直接搜索 `cloudmusic` 安装；
   - 或在已安装 MyGo Music 的设备上打开链接 [`mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic`](mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic)；
   - 或在 **插件 → `+` → 从 GitHub 安装** 中填入 `MiohalationM/mygo-music-cloudmusic`；
   - 也可从 [Releases](https://github.com/MiohalationM/mygo-music-cloudmusic/releases) 下载 `cloudmusic-*.zip` 本地安装。
2. 安装后在左上角来源选择器中选择 **网易云音乐**，使用网易云手机 App 扫码登录即可。

## 私人漫游没有歌曲时

私人漫游、心动模式及场景漫游依赖网易云的个性化服务。关闭该服务时，账号即使已登录，电台接口也可能返回空列表。请在网易云官方 App 的 **设置 → 消息和隐私 → 个性化服务** 中确认开关已开启。

## 开发与验证

运行不需要构建或依赖安装；Node 和 Python 仅用于本地检查、单测及打包：

```sh
npm run check
npm test
npm run pack
```

## 致谢与许可

- 本项目基于 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（其协议与映射又改编自 `egoist/mygo-cloudmusic`），完整第三方署名与变更记录见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 遵循 [AGPL-3.0](LICENSE) 开源许可。
