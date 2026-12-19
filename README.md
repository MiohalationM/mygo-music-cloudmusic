# 网易云音乐 · MyGo Music 插件 (`cloudmusic`)

面向 [MyGo Music](https://github.com/egoist/mygo-music)（`0.1.21+`）的网易云音乐插件，开箱即用，无需额外搭建后端服务。

本项目基于 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（`v0.1.15`，AGPL-3.0）继续完善官方接口适配，完整保留上游提交历史与署名，通用改进也已回馈上游（[PR #36](https://github.com/sogud/mygo-music-netease/pull/36)、[PR #37](https://github.com/sogud/mygo-music-netease/pull/37)）。插件使用独立 ID（`cloudmusic`），可与原版 `netease` 插件共存，互不覆盖。

## 安装

- **插件市场**：打开 MyGo Music → **插件**，搜索 `cloudmusic` 一键安装
- **链接安装**：点击 [`mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic`](mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic)
- **手动安装**：在 MyGo Music → **插件 → `+` → 从 GitHub 安装** 中填入 `MiohalationM/mygo-music-cloudmusic`，或从 [Releases](https://github.com/MiohalationM/mygo-music-cloudmusic/releases) 下载 ZIP 本地导入

安装后在左上角来源选择器切换至 **网易云音乐**，用手机网易云 App 扫码登录即可。

## 主要功能

- **个性化发现页**：登录后展示私人定制的推荐歌单、雷达歌单、最近常听（歌单与专辑）、风格/红心相似单曲推荐、每日推荐与私人雷达动态封面，并支持「分类日推」和侧栏「精选歌单」广场；自动还原无水印高清封面
- **私人漫游**：支持私人漫游、心动模式、熟悉的歌、新发现，以及运动、专注、深夜 emo、通勤、助眠、放松 6 种场景漫游
- **个人曲库与主页**：侧栏直达我喜欢的音乐、最近播放（最近 100 首）、收藏的专辑、关注的歌手与我的播客；点左下角头像可打开「我的主页」，集中查看听歌排行、音乐云盘与个人收藏
- **完整互动与管理**：支持收藏/取消收藏专辑与歌单、关注/取关歌手、订阅播客与单集点赞、跳转播客主播主页；支持歌单新建、重命名、删除、增删歌曲与拖拽排序
- **搜索与播放体验**：支持搜索实时联想、歌曲/专辑/歌手/歌单/播客分类搜索、标准/高音质/无损播放（插件设置中可开启「无损优先请求 Hi-Res」）、逐字歌词与翻译、听歌记录同步
- **评论体验**：支持突破千条上限持续翻页、评论点赞与发表评论，自动将网易云 `[大哭]` 等文字表情转为原生 Emoji

## 常见问题

**私人漫游或个性化推荐没有内容？**  
私人漫游、心动模式及场景漫游依赖网易云的个性化服务。请在网易云官方 App 的 **设置 → 消息和隐私 → 个性化服务** 中确认已开启。

## 开发

无需构建或安装依赖，Node 与 Python 仅用于本地校验、测试与打包：

```sh
npm run check
npm test
npm run pack
```

## 致谢与许可

- 基于 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（其协议与映射改编自 `egoist/mygo-cloudmusic`），完整第三方署名见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 遵循 [AGPL-3.0](LICENSE) 开源许可
