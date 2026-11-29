# 交换契约

`applications` 按 client_id 区分接入，controller 表示实际运营方，sector 表示已批准共享一类身份的范围，entry 表示公开入口。scope_changes 由应用接入管理方发布。
`portability` 中 person 是街道身份服务内的合成编号，应用不能依赖它。旧方和接任方用各自的 client_id 及本地 reader_id 处理接收。用户授权按 category 区分进度、笔记或推荐偏好。接收事件的 operation_ref 对应实际尝试，receipt 表示接收端已经接受资料，未出现 receipt 不说明已经接收。不同端提交的请求分别透过应用身份认证。

`login-proofs` 是身份中介本地接收的认证回包，aud 和 nonce 对应正在办理的应用登录。应用不能直接领取内部回包。
联调签名采用 Ed25519，payload 保存实际签名的 UTF-8 JSON 字节，payload 和 signature 用 base64url。trust 保存来源的公开验签材料。
