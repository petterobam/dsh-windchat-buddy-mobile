# 有风 Buddy 移动端

这是有风 Buddy Mobile 客户端的配套远程连接插件。

## 下载

- **Android（官网 APK）**：<https://aigc-oss.huacemedia.com/upload/wind-chat/install/mobile/windchat-buddy-mobile.apk>
- **产品页与扫码下载**：<https://chat.huacemedia.com/product#buddy-downloads>
- **iOS（TestFlight 内测）**：产品页会展示当前邀请链接。

![Android 下载二维码](https://aigc-oss.huacemedia.com/upload/wind-chat/install/mobile/download-qr.png)

Android 与桌面端使用同一条 OSS 分发链路；iOS 首版只走 TestFlight 内测。


## 产品截图

截图来自 Android 客户端，展示首次启动、账号与电脑连接、设置入口。

| 欢迎与登录 | 账号与连接电脑 | 设置入口 |
| :---: | :---: | :---: |
| <img src="https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-windchat-buddy-mobile/guide/0.1.9/welcome-zh.png" alt="有风 Buddy Mobile 欢迎页" width="240"> | <img src="https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-windchat-buddy-mobile/guide/0.1.9/connection-zh.png" alt="有风 Buddy 账号与连接电脑页面" width="240"> | <img src="https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-windchat-buddy-mobile/guide/0.1.9/settings-zh.png" alt="有风 Buddy 移动端设置入口" width="240"> |

## 连接手机

1. 在电脑端打开 **设置 → 有风 Buddy 移动端**。
2. 选择 **设备配对**，生成一次性二维码。
3. 在手机上打开 **有风 Buddy Mobile**，使用相同的有效账号登录。
4. 扫描二维码，并在电脑端确认手机名称和设备指纹。
5. 配对完成后，手机可以访问当前电脑上的 DSH 工作区、会话、审批和问题；业务插件 ProjectCatalog 以彩色小标签展示。

配对信息保存在手机的安全存储中。电脑端撤销设备后，当前连接、Peer 与 stream 会立即终止；手机保留本地离线缓存供导出，设备关联信息会与电脑端同步。

## 模型与隐私

登录后手机自动同步华策模型，只保存模型选择，不保存个人 MaaS Key。模型调用通过有风 Chat 的短时凭证与受控代理完成；登录过期后本地模型凭据立即清理，重新登录会重新同步。

移动端埋点默认开启且不提供关闭设置，只采集设备、版本、平台和功能结果，不采集对话正文、文件名、路径、Prompt、附件、字幕或 Token。

## 常见问题

- **模型暂不可用**：保持网络连接，点击模型卡重试；配对和消息功能不受影响。
- **相机权限被拒绝**：在系统设置中允许相机后重新进入扫码页；也可以选择从相册识别二维码。
- **设备已撤销**：重新让电脑端生成配对码并扫码；本地离线缓存不会被自动删除。
