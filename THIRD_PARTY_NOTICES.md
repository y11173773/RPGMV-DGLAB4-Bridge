# 第三方开源组件声明 (Third-Party Notices)

本项目的独立网页控制台（`www/dglab-ui/vendor/`）内置了以下第三方开源库的离线发行文件，仅用于确保本地局域网/离线环境下控制台可正常加载运行，各组件的著作权与许可协议归其原作者所有：

1. **dglab-kit** (`v1.0.6`)
   - 仓库地址：https://github.com/dungeonlab-open/dglab-kit
   - 用途：DG-LAB 4 官方 WebSocket (V4) 协议客户端与内置波形库。

2. **eventemitter3** (`v5.0.4`)
   - 仓库地址：https://github.com/primus/eventemitter3
   - 开源协议：MIT License
   - 用途：`dglab-kit` 的事件派发依赖。

3. **qrcode-generator** (`v1.4.4`)
   - 仓库地址：https://github.com/kazuhikoarase/qrcode-generator
   - 开源协议：MIT License
   - 用途：在本地离线生成 DG-LAB 4 App 配对二维码。

如上述任何项目的版权方对离线打包分发有异议，请联系仓库维护者移除并改为动态引入。
