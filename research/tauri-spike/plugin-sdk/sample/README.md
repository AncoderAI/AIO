# 样例（仅夹具有效）

本目录是一条完整第三方样例包及辅助夹具，**仅用于离线夹具与测试，不构成真实发布证据**。

## 夹具密钥警告

`keys/TEST-ONLY-fixture-release-key.json` 与 `keys/TEST-ONLY-fixture-policy-key.json` 是带 `testOnly: true` 的开发夹具密钥，**仅夹具有效，禁止用于真实发布、生产签名或任何真实身份**。它们由公开标签派生，不具备保密性。SDK 打包入口会拒绝 `testOnly !== true` 的密钥。

## 内容

| 路径 | 说明 |
| --- | --- |
| `input/manifest.json` | 制包输入清单（含 panel 贡献与可选 `theme` 能力） |
| `package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.manifest.json` | 原始清单字节 |
| `package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.release.json` | 签名绑定原文的 release 描述 |
| `package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.sig.json` | `aio.plugin.release.v1` 域 Ed25519 签名 |
| `package/AIO_plugin_acme_reader_1.0.0_any-any-none_trial.SHA256SUMS.txt` | 覆盖上述三个原件，LF、升序、不含自身 |
| `policy/distribution.json` | 受控策略快照样例（批准 sourceId `lab`、发布者 `acme`、目标 any-any-none、渠道 trial） |
| `policy/distribution.sig.json` | 策略快照的 `aio.plugin.policy.v1` 域签名 |
| `keys/TEST-ONLY-fixture-release-key.json` | 测试发布夹具密钥（testOnly） |
| `keys/TEST-ONLY-fixture-policy-key.json` | 测试策略夹具密钥（testOnly） |

样例时间线：`issuedAt=1799999995000`、`publishedAt=1799999998000`、有效期至 `1800172800000`（左闭右开），夹具验证时间使用 `now=1800000000000`。

## 离线自检

```ts
import { readFileSync } from 'node:fs'
import { parsePolicySnapshot, validatePolicyFile, validateReleaseGroup, verifySha256Sums } from '../index'

const policyBytes = readFileSync('sample/policy/distribution.json')
const policySig = readFileSync('sample/policy/distribution.sig.json')
const policyKey = JSON.parse(readFileSync('sample/keys/TEST-ONLY-fixture-policy-key.json', 'utf8'))
const signed = validatePolicyFile(policyBytes, policySig, {
  now: 1800000000000, publicKey: policyKey.publicKey, keyId: policyKey.keyId, domain: 'lab',
})
const policy = signed.ok ? signed.value.policy : parsePolicySnapshot(policyBytes)
```

随后以 `now=1800000000000` 与 `expected: { sourceId: 'lab', channel: 'trial' }` 调用 `validateReleaseGroup`，并用 `verifySha256Sums` 核对三个原件。测试位于 `tests/backend/plugin-distribution/plugin-sdk.test.ts`。
