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
| **个性化发现页** | 私人推荐歌单、雷达歌单、最近常听（歌单与专辑）、风格 / 红心相似单曲推荐、每日推荐与私人雷达动态封面、分类日推、无水印高清封面 |
| **精选与榜单** | 侧栏直达「精选歌单」广场（支持全部分类筛选与翻页）与官方排行榜 |
| **私人漫游** | 私人漫游、心动模式、熟悉的歌、新发现，以及运动、专注、深夜 emo、通勤、助眠、放松 6 种场景漫游 |
| **个人曲库与主页** | 侧栏直达我喜欢的音乐、最近播放（最近 100 首）、收藏的专辑、关注的歌手、我的播客；点头像打开「我的主页」汇总查看听歌排行与音乐云盘 |
| **互动与歌单管理** | 收藏 / 取消收藏专辑与歌单、关注 / 取关歌手、订阅播客与单集点赞、跳转播客主播主页；歌单新建、重命名、删除、增删歌曲与拖拽排序 |
| **搜索与音质** | 搜索框实时联想、五类资源分页搜索、标准 / 高音质 / 无损播放（选择「无损」时可尝试请求 Hi-Res，实际音质以歌曲版权及账号权限为准）、逐字歌词与翻译、听歌记录同步 |
| **评论体验** | 突破千条上限持续翻页、评论点赞与发表评论、自动将网易云文字表情（如 `[大哭]`）转换为原生 Emoji |

## 常见问题

> **私人漫游或个性化推荐没有内容？**  
> 私人漫游、心动模式及场景漫游依赖网易云的个性化服务。请在网易云官方 App 的 **设置 → 消息和隐私 → 个性化服务** 中确认开关已开启。

## 开发

运行无需构建或安装依赖，Node 与 Python 仅用于本地语法检查、测试与打包：

```sh
npm run check
npm test
npm run pack
```

## 致谢与许可

- 本项目基于 [`sogud/mygo-music-netease`](https://github.com/sogud/mygo-music-netease)（`v0.1.15`，其协议与映射改编自 `egoist/mygo-cloudmusic`）继续完善官方接口适配，完整保留上游提交历史与署名，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 遵循 [AGPL-3.0](LICENSE) 开源许可。
