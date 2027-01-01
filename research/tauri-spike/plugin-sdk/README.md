# AIO Plugin SDK v1（离线工具）

P8 单元 B 的离线 SDK。按 `docs/plugin/P8-DESIGN.md` §2、§3.1、§3.3、§8 实现，只包含纯类型、严格校验器、离线打包与验签源码、样例和独立 SHA256SUMS 生成器。

## 边界

- 不 import 宿主私有模块；仅复用 `research/tauri-spike/contracts/plugins/` 的纯函数与类型（`distribution.ts`、`packages.ts`）。
- 无网络、无账号、无安装钩子、不执行包内代码、不解压载荷、不生成或读取私有发布密钥。
- 唯一例外是 `sample/keys/` 下的两份测试夹具密钥，均带 `testOnly: true`，**仅夹具有效**，绝不可用于真实发布。打包入口 `packRelease`/`packSdk` 只接受 `testOnly: true` 且公钥、私钥与 keyId 相互匹配的夹具密钥。
- 宿主仍独立重做全部校验；本 SDK 结果只作为作者离线自检与夹具证据，不替代宿主策略、根锚、时钟或撤销检查。

## 文件

| 文件 | 作用 |
| --- | --- |
| `types.ts` | 纯类型与常量：SDK 版本、签名域、字节上限、`.sdk.json`、信任锚与结果类型 |
| `result.ts` | `SdkResult` 构造函数 |
| `strict.ts` | 严格 UTF-8（无 BOM）、字节/字符/深度上限、重复键与原型键拒绝 |
| `subset.ts` | 分发子集与 G1 文本过滤（manual、空权限、skill/command/panel、拒绝 query/保留符号/路径/脚本/主动内容） |
| `sign.ts` | Node `crypto` Ed25519 分离签名与验签；keyId 为 SPKI DER 公钥 SHA-256；0x00 域分隔 |
| `checksums.ts` | 独立 SHA256SUMS 生成、严格解析与校验；LF、文件名升序、两个空格、不含自身、拒绝目录成分与同名异内容覆盖 |
| `validate.ts` | `validateReleaseGroup`（release/manifest/sig 文件组）与 `validatePolicyFile`（policy/sig 文件组） |
| `descriptor.ts` | `<prefix>.sdk.json` 严格解析与构造 |
| `pack.ts` | `packRelease`（输入目录 → `.manifest/.release/.sig` + `<prefix>.SHA256SUMS.txt`）、`packSdk` |
| `verify.ts` | §3.3 独立验证器：先验 `.sdk.sig.json` 再核信任锚、ZIP 字节与 SHA256SUMS |
| `cli.ts`、`bin/aio-plugin-sdk.mjs` | 离线命令行入口（Node 24 类型剥离，无依赖） |
| `sample/` | 一条完整第三方样例包、样例策略、夹具密钥与说明 |

## 导出

```ts
// validate
validateReleaseGroup({ manifest, release, signature }, { now, policy, expected? }) => SdkResult<ValidatedRelease>
validatePolicyFile(policyBytes, signatureBytes, { now, publicKey, keyId?, delegationDigest?, domain? }) => SdkResult<ValidatedPolicy>
parsePolicySnapshot(policyBytes) => SdkResult<Policy>

// pack
packRelease(options: PackReleaseOptions) => SdkResult<ReleasePackResult>
packSdk(options: PackSdkOptions) => SdkResult<SdkPackResult>
parseTestSigningKey(bytes) => SdkResult<TestSigningKey>

// verify
verifySdkArtifact({ prefix, zip, descriptor, signature, sums }, trust: SdkTrust) => SdkResult<VerifiedSdk>
verifySdkDirectory(directory, prefix, trust: SdkTrust) => SdkResult<VerifiedSdk>
readSdkFiles(directory, prefix) => SdkResult<SdkArtifactFiles>

// 校验和与严格 JSON
buildSha256Sums(files, { self? }) => SdkResult<{ text, entries }>
parseSha256Sums(bytesOrText) => SdkResult<{ text, entries }>
verifySha256Sums(sums, files, { self?, exact? }) => SdkResult<ChecksumEntry[]>
strictJsonBytes(bytes) / strictJsonText(text) / decodeStrictText(bytes)

// 签名
signDetached(domain, rawBytes, testKey) => SdkResult<ReleaseSignature>
verifyDetached(domain, rawBytes, signature, publicKeyBase64) => SdkResult<true>
sha256Hex(bytesOrText) / parseSpkiPublicKey(base64)

// CLI
runCli(argv, io?) => exitCode (0 成功，1 失败，JSON 输出)
```

错误码沿用冻结契约：`invalid`（格式/未知字段/未知算法/重复键）、`too_large`（字节/字符/嵌套超限）、`denied`（越域、错源、错目标、错渠道、未批准、撤权/撤销、缺可信摘要）、`integrity`（签名、摘要、清单身份、ZIP 字节、校验和不符）、`stale`（过期、未生效、策略/批准/授权不在有效期）、`conflict`（前缀/文件名冲突、同名异内容覆盖）、`unavailable`（读写失败）。

## 命令

在仓库根或 SDK 目录执行（Node.js 24+，无外部依赖）：

```bash
# 从输入目录制包（输入目录只含 manifest.json）并生成 SHA256SUMS
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs pack <inputDir> <outputDir> \
  --source lab --channel trial --target any-any-none --key <TEST-ONLY-key.json> \
  --issued-at 1799999995000 --expires-at 1800172800000 --host-api 1-2 \
  --interfaces '{"panel":{"methods":{"openPanel":[2,1,3]},"events":{"changed":[1,2]}}}'

# 校验策略签名文件组
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs validate policy <policy.json> <policy.sig.json> \
  --key <spki-base64.txt> --now 1800000000000 [--key-id <hex>] [--delegation <hex>] [--domain lab]

# 按受信策略快照校验 release 文件组
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs validate release \
  <prefix.manifest.json> <prefix.release.json> <prefix.sig.json> <policy.json> \
  --now 1800000000000 [--source lab] [--channel trial] [--target any-any-none]

# 生成 SDK 描述与签名
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs pack-sdk <sdk.zip> <outputDir> \
  --sdk-version 1.0.0 --channel trial --key <TEST-ONLY-sdk-key.json> \
  --delegation <delegationDigest> --issued-at <ms> --expires-at <ms>

# 独立验证 SDK 包（先验签再核字节与 SHA256SUMS）
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs verify sdk <dir> <prefix> --trust <trust.json>

# 校验 SHA256SUMS 覆盖的传输文件
node research/tauri-spike/plugin-sdk/bin/aio-plugin-sdk.mjs verify sums <prefix.SHA256SUMS.txt> <file>...
```

`packRelease` 文件名前缀为 `AIO_plugin_<publisher>_<id>_<version>_<os>-<arch>-<abi>_<channel>`，生成 `.manifest.json`、`.release.json`、`.sig.json` 与 `<prefix>.SHA256SUMS.txt`。`packSdk` 前缀为 `AIO_plugin-sdk_<sdkVersion>_<channel>`，生成 `.sdk.json`、`.sdk.sig.json` 与覆盖 SDK ZIP 的 `<prefix>.SHA256SUMS.txt`。输入清单原文逐字节保留，因此空白或换行变化会改变身份。

## 验签与域

- 签名原文：`utf8(domain) || 0x00 || rawFileBytes`；`Ed25519`，`signature` 为 64 字节标准带填充 Base64，`keyId` 为 SPKI DER 公钥 SHA-256 小写十六进制。
- 域：`aio.plugin.release.v1`（release）、`aio.plugin.policy.v1`（策略快照）、`aio.plugin.sdk.v1`（SDK 描述）。
- 拒绝重序列化验签、算法协商、keyId 不一致与未知字段；`.release.json` 与 `.sdk.json` 的原始字节即签名对象。

## 样例与夹具

见 [sample/README.md](sample/README.md)。样例只证明离线制包/验签流程与夹具行为，未实现或宣称真实发布密钥、第三方 L11、宿主注册/使用/卸载、跨主版兼容或发布回滚。
