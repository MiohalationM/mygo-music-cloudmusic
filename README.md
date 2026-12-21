<div align="center">

# 网易云音乐 · MyGo Music 插件

**开箱即用的网易云音乐完整适配插件，无需额外后端服务**

[![Release](https://img.shields.io/github/v/release/MiohalationM/mygo-music-cloudmusic?style=flat-square&color=d43c33)](https://github.com/MiohalationM/mygo-music-cloudmusic/releases)
[![MyGo Music](https://img.shields.io/badge/MyGo%20Music-0.1.21%2B-111111?style=flat-square)](https://github.com/egoist/mygo-music)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue?style=flat-square)](LICENSE)

[**一键安装到 MyGo Music**](mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic) · [下载 MyGo Music](https://github.com/egoist/mygo-music/releases/latest) · [下载插件 Release](https://github.com/MiohalationM/mygo-music-cloudmusic/releases) · [反馈问题](https://github.com/MiohalationM/mygo-music-cloudmusic/issues)

<br/>

<img src="assets/preview.png" alt="MyGo Music 网易云音乐插件预览" width="100%" />

</div>

---

## 安装

本插件需要在 [MyGo Music](https://music.egoist.dev)（[GitHub](https://github.com/egoist/mygo-music) · [下载最新版](https://github.com/egoist/mygo-music/releases/latest)，版本 0.1.21 及以上）中使用，请先安装好播放器。

插件使用独立 ID（`cloudmusic`），**可与原版 `netease` 插件共存，互不覆盖**。

- **插件市场（推荐）**：打开 MyGo Music → **插件**，直接搜索 `cloudmusic` 安装
- **一键安装链接**：点击 [`mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic`](mygo-music://install-plugin?repo=MiohalationM/mygo-music-cloudmusic)
- **GitHub / 本地导入**：在 **插件 → `+` → 从 GitHub 安装** 中填入 `MiohalationM/mygo-music-cloudmusic`，或前往 [Releases](https://github.com/MiohalationM/mygo-music-cloudmusic/releases) 下载 `cloudmusic-*.zip` 导入

安装后在左上角来源选择器切换至 **网易云音乐**，用手机网易云 App 扫码登录即可使用。

## 功能一览

| 模块 | 支持内容 |
| :--- | :--- |
| **个性化发现页** | 每日推荐黑胶头图、对齐原版的「精选推荐」（私人雷达、艺人精选、风格日推、心情氛围歌单、新热趋势等官方卡片）、私人推荐歌单、雷达歌单、最近常听（歌单与专辑）、风格 / 红心相似单曲推荐与无水印高清封面；未登录亦可直接浏览公开歌单与榜单 |
| **精选与榜单** | 「精选歌单」展示接口返回的全部分类，支持翻页。排行榜优先采用网易云新版分类，旧版独有的榜单收在「更多榜单」中，新版不可用时自动回退 |
| **私人漫游** | 私人漫游、心动模式、熟悉的歌、新发现，以及运动、专注、深夜 emo、通勤、助眠、放松 6 种场景漫游 |
| **个人曲库与主页** | 侧栏直达我喜欢的音乐、最近播放（最近 100 首）、收藏的专辑、关注的歌手、我的播客；点头像打开「我的主页」汇总查看听歌排行与音乐云盘 |
| **互动与歌单管理** | 收藏 / 取消收藏专辑与歌单、关注 / 取关歌手、订阅播客与单集点赞、跳转播客主播主页；歌单新建、重命名、删除、增删歌曲与防冲突拖拽排序 |
| **搜索与音质** | 搜索框实时联想、五类资源分页搜索、标准 / 高音质 / 无损播放（支持「无损优先请求 Hi-Res」，无可用时自动回落标准无损）、逐字歌词与翻译、听歌记录同步 |
| **评论体验** | 突破千条上限持续翻页、评论点赞与发表评论、自动将网易云文字表情（如 `[大哭]`）转换为原生 Emoji |

## 常见问题

- **为什么重启后播客单集的点赞状态可能看不到？**
  网易云的节目列表有时只返回点赞总数。插件会在本次登录期间记住已成功提交的单集点赞和取消操作，重启插件或切换账号后会清空这份记录。
- **私人漫游或个性化推荐没有内容？**  
  私人漫游、心动模式及场景漫游依赖网易云的个性化服务。请在网易云官方 App 的 **设置 → 消息和隐私 → 个性化服务** 中确认开关已开启。
- **部分歌曲无法播放或未能切换到 Hi-Res / 无损？**  
  本插件不会绕过版权或会员限制，实际可播放音质与完整曲目权限完全取决于当前登录账号与曲目本身；开启「无损优先请求 Hi-Res」后，若单曲无可用 Hi-Res 会自动回落到标准无损。

## 开发

运行无需构建或安装依赖，Node 与 Python 仅用于本地语法检查、测试与打包：

```sh
npm run check
npm test
npm run pack
```

## 致谢

- [**MyGo Music**](https://github.com/egoist/mygo-music) — 简洁轻量的桌面音乐播放器与插件宿主
- [**`sogud/mygo-music-netease`**](https://github.com/sogud/mygo-music-netease) 与 [**`egoist/mygo-cloudmusic`**](https://github.com/egoist/mygo-cloudmusic) — 本项目基于 `sogud/mygo-music-netease`（`v0.1.15`）继续完善官方接口适配，完整保留上游提交历史与协议署名
- [**`AkinoKaede/mygo-music-netease-cloud-music`**](https://github.com/AkinoKaede/mygo-music-netease-cloud-music) 以及 `jieye666`、`lng205` 等开源社区贡献者 — 完整的第三方来源与变更署名见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## 免责声明

> [!NOTE]
> 请在使用或分发本项目前仔细阅读以下说明：

- **非官方声明**：本项目为独立开源的第三方插件，与网易云音乐及 MyGo Music 官方均无隶属、合作或授权关系。
- **用途与版权**：本项目仅供个人学习与技术交流使用，不托管、缓存或分发任何音频资源，也不提供绕过版权或会员限制的功能；网易云音乐相关名称、商标以及音乐、歌词、封面等内容版权均归原权利方所有。
- **隐私与数据**：所有请求均在本地直接连接官方服务，不经过任何第三方中转服务器；登录凭据仅保存在 MyGo Music 的本地私有存储中，退出登录或移除插件即可清除。
- **风险与联系**：因上游接口变更或使用方式引发的功能异常、账号风控等问题需由使用者自行承担；如权利方认为本项目存在不妥之处，请通过 [Issues](https://github.com/MiohalationM/mygo-music-cloudmusic/issues) 联系处理。

## 许可协议

本项目源码遵循 [AGPL-3.0](LICENSE) 开源许可。该许可仅适用于本插件源代码本身，不涵盖任何第三方平台的音乐内容或服务访问权限。
