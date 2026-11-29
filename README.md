# 跨运营方续读移交

两家独立数字阅读服务的身份中介、联邦登录与读者授权数据移交实现。
面向街道身份登录：日常认证为每个批准的身份范围提供稳定的成对标识，
续读运营方更换时支持读者本人授权的、按类别的一次性进度移交。

## 设计要点

- **三事实分离**：运营主体（`controller`）、身份范围（`sector`）、公开入口（`entry`）
  互相独立。只换入口不换范围，读者标识与进度连续；主体变化必须启用独立范围。
- **成对标识不可关联**：标识按 sector 用独立 HMAC 密钥派生，同一范围稳定、
  跨范围无法互相推知，且不暴露街道内部编号。
- **移交不是对照库**：一次性领取码 + 一次性交付授权，没有任何可重复查询的
  新旧账号映射接口；非参与方查询统一 404，无法枚举他人是否迁移。
- **本人证明与同意范围双重核对**：应用侧用户切换返回 `subject_changed`，
  同意类别变化使旧领取码作废，接任方在自身身份与接收资格确认后才能取数。
- **撤回与收据**：交付前可撤回；交付/完成后撤回被拒，已发生的移交不可掩盖。
  双方可凭本人身份查询办理状态，响应丢失后可幂等恢复同一收据。
- **未迁移者不受影响**：没有发起移交的读者在新应用无导入、无提示、不被归并。

协议细节见 [docs/protocol.md](docs/protocol.md)，交换资料字段含义见
[exchange.md](exchange.md)。

## 在本机运行

使用 Node.js 22，无第三方依赖。

```sh
npm ci --offline --no-audit   # 无依赖，仅校验 lockfile
npm test                      # 33 个单元/集成/资料契约测试
npm run demo                  # 五个业务场景的中文联调剧本
npm start                     # 启动中介 + 街道身份服务 + 三家阅读应用
```

启动后监听：

| 服务 | 地址 | 主体 / 范围 |
| --- | --- | --- |
| 身份中介 | http://127.0.0.1:7100 | — |
| 街道身份服务 | http://127.0.0.1:7101 | community-id |
| 旧阅读应用 | http://127.0.0.1:7201 | willow / sector-a（可导出） |
| 入口别名应用 | http://127.0.0.1:7202 | willow / sector-a |
| 接任阅读应用 | http://127.0.0.1:7203 | reed / sector-b（可接收） |

### 手工调用示例

```sh
# 同一街道身份在两边登录，得到不同 sector 的成对标识
curl -s -X POST http://127.0.0.1:7201/api/login \
  -H 'content-type: application/json' -d '{"resident":"resident-uk"}'
curl -s -X POST http://127.0.0.1:7203/api/login \
  -H 'content-type: application/json' -d '{"resident":"resident-uk"}'
```

完整移交剧本（登录 → 灌资料 → 双边授权 → 领取码 → 接手 → 收据查询）见
`scripts/demo.mjs`，与集成测试 `test/integration.test.mjs` 使用同一套应用接口。

## 目录结构

```
config/local.json        本地端口、开发密钥与应用接收资格
data/                    既有合成交换资料（登记册、登录回包、移交信封）
docs/protocol.md         身份与移交协议说明
src/lib/                 登记册、成对标识、Ed25519 回包、JWT、移交状态机
src/broker/server.mjs    身份中介：登录、令牌、移交交易、收据
src/idp/server.mjs       街道身份服务：Ed25519 登录回包
src/app/reader-app.mjs   阅读应用工厂（旧应用/别名/接任方按登记册分化）
scripts/demo.mjs         可运行的业务场景剧本
test/                    单元测试、端到端集成测试、资料契约测试
```

`config/local.json` 中的密钥仅用于本地联调；真实部署必须替换并接入正式
街道身份源与带审计的持久存储。
