# 网易云音乐 Plus · MyGo Music 插件

本仓库是基于上游 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（`v0.1.15`，AGPL-3.0）维护的个人功能增强版 Fork，面向 [MyGo Music](https://github.com/egoist/mygo-music) `0.1.21` 及以上版本，无需额外服务。

核心改动中可独立合入的部分已回馈上游（[PR #36](https://github.com/sogud/mygo-music-netease/pull/36) 发现页个性化与去水印封面、[PR #37](https://github.com/sogud/mygo-music-netease/pull/37) 评论超 1000 条 `beforeTime` 游标翻页）；本 Fork 汇总了完整增强功能，方便直接安装体验。

## 相对上游 `v0.1.15` 的增强内容

- **个性化发现页**：
  - 登录后「推荐歌单」改走 `/api/v1/discovery/recommend/resource`（自动去重私人雷达并展示推荐理由），失败时依次回退 `HOMEPAGE_BLOCK_PLAYLIST_RCMD` 与公开列表；
  - 通过单次 `/api/batch` 补齐 **雷达歌单**、**最近常听（歌单 + 专辑）**、**风格单曲推荐**、**红心相似单曲推荐**，以及每日推荐/私人雷达入口的真实个人动态封面与文案；
  - 新增 **分类日推**（按曲风、语种、情绪、场景）与侧栏 **精选歌单广场**（`/api/playlist/highquality/tags` + `/api/playlist/highquality/list`）；
  - 自动清理网易云雷达/动态封面的 `imageView` + `watermark` 水印管道参数，还原纯净原版封面并支持宿主 `{size}y{size}` 按需缩略图。
- **收藏、关注与我的主页**：
  - 侧栏新增 **最近播放**（最近 100 首）、**收藏的专辑**（`savedAlbums`）与 **关注的歌手**（`followed:artists`）；
  - 支持专辑收藏/取消收藏（`saveAlbum`，详情页回显 `saved`）、歌手关注/取消关注（`followArtist`，歌手页回显 `following`）、歌单收藏/取消收藏（`savePlaylist`）、播客订阅/取消订阅（`subscribeShow`）、播客单集点赞（`likeEpisode`）与主播主页跳转（`publisherPage`）；
  - 接入账号菜单 **我的主页**（`account().page = "me"`），为常用入口卡片自动配齐个人封面，并汇总展示关注的歌手、收藏的专辑与个人歌单。
- **音质与播放**：
  - 插件设置新增 **「无损音质优先请求 Hi-Res」** 开关（`preferHires`），不支持 Hi-Res 的歌曲自动回落标准无损；
  - 新增 `recent()`（`/api/play-record/song/list`）与 `played({ id })`（`/api/feedback/weblog`）。
- **搜索联想与完整歌单管理**：
  - 新增搜索框实时联想建议 `suggest()`；
  - 补齐 `createPlaylist`（新建）、`renamePlaylist`（重命名）、`deletePlaylist`（删除）与 `movePlaylistTrack`（拖拽排序）。
- **私人漫游增强**：
  - 启用 **心动模式**（`HEART`，`/api/playmode/intelligence/list`）；
  - 新增 6 个实测生效的场景漫游（运动、专注、深夜 emo、通勤、助眠、放松，`SCENE_RCMD`），自动触发 MyGo Music 的封面卡片网格布局。
- **评论与红心体验优化**：
  - 修复评论翻页超过 1000 条时因接口 `offset <= 1000` 上限提前结束的问题，自动切换 `beforeTime` 游标续翻；
  - 支持评论点赞/取消点赞（`likeComment`）与发表评论（`postComment`）；
  - 将网易云评论中的 `[大哭]`、`[亲亲]`、`[哭哭]` 等常见文字表情码自动映射为原生 Emoji；
  - 为 `like()` 与 `likedIDs()` 增加 `-460 / 460 / 405` 退避重试，降低红心同步失败概率。

## 安装和使用

1. **一键安装（推荐）**：在已安装 MyGo Music 的设备上打开链接 [`mygo-music://install-plugin?repo=MiohalationM/mygo-music-netease`](mygo-music://install-plugin?repo=MiohalationM/mygo-music-netease)，或在 MyGo Music → **插件 → `+` → 从 GitHub 安装** 中填入 `MiohalationM/mygo-music-netease`。
   - 也可从本仓库 [Releases](https://github.com/MiohalationM/mygo-music-netease/releases) 下载 `netease-*.zip` 本地安装。
   - 本插件保持 `id: "netease"`，从原版 `sogud/mygo-music-netease` 覆盖安装时可无缝保留已有的网易云登录会话。
2. 安装后在来源选择器中选择 **网易云音乐 Plus**，扫码登录即可使用全部功能。

## 私人漫游没有歌曲时

私人漫游、心动模式及场景漫游依赖网易云的个性化服务。关闭该服务时，账号即使已经登录，电台接口也可能返回空列表。请在网易云官方 App 的 **设置 → 消息和隐私 → 个性化服务** 中确认开关已开启。

## 开发与验证

运行不需要构建或依赖安装；Node 和 Python 仅用于本地检查、单测及打包：

```sh
npm run check
npm test
npm run pack
```

## 致谢与许可

- 本项目 fork 自 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（其协议与映射又改编自 `egoist/mygo-cloudmusic`），完整第三方署名与历史变更见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 遵循 [AGPL-3.0](LICENSE) 开源许可。
