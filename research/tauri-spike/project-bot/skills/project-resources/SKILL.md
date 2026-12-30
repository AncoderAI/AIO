---
name: project-resources
description: 用户要查看、选择、切换或管理项目授权的本地与远程执行节点时使用。
---

# 本地与远程执行资源统一管理

查询宿主现有节点清单和在线状态。核对工具链、工作目录、资源余量和允许传输的数据。优先满足用户的本地限定，远端必须已获授权，不能因本地繁忙自动上传文件或凭证。

用已有节点工具执行获准操作并检查运行标识。掉线后先对账，确认旧任务终止再改派。返回实际执行位置、结果及限制。没有可用远程接口时如实说明。

## 宿主侧预检

宿主用现有项目权限和节点接口登记、撤销和查询节点。仅将当前项目、工作目录下已核实的快照交给 `node scripts/resources.mjs`，标准输入和输出各一个 JSON 对象。模型不能提供节点目录、授权、数据范围、运行状态或回执。脚本不连接节点、不登记授权、不派发。宿主未接入时不要自行拼装快照或改用 SSH。

```json
{
  "action": "plan",
  "projectId": "p1",
  "workspaceId": "w1",
  "localOnly": false,
  "tools": ["node24"],
  "slots": 1,
  "dataIds": ["bundle1"],
  "nodes": [
    {"nodeId":"n1","projectId":"p1","workspaceId":"w1","kind":"remote","authorized":true,"online":true,"tools":["node24"],"freeSlots":2,"allowedDataIds":["bundle1"]}
  ]
}
```

仅新任务可用 plan。localOnly 缺省为 true。用户指定节点时加 nodeId，不能静默替换。slots 是所需并发槽位。dataIds 必填，代表宿主核定的全部输入，空数组表示无数据传输。只传不含敏感信息的标识，禁止路径、文件内容、环境变量和凭证。远端须逐项匹配允许清单。本地读取也须宿主校验。按宿主顺序列出合格节点，本地优先，selected 为首选或 null。excluded 仅解释本范围内已授权节点的限制。派发前宿主重新核对权限、输入清单和可用资源并原子占用。

## 断线与取消

```json
{"action":"reconcile","run":{"projectId":"p1","jobId":"j1","nodeId":"n1","runId":"r1"},"cancelRequested":true,"receipt":{"projectId":"p1","jobId":"j1","nodeId":"n1","runId":"r1","status":"running"}}
```

宿主保存每次执行唯一的 runId 和取消意图。断线、查询失败或无最新可信回执时传 receipt 为 null，保持占用并等待重查。重连后只使用宿主校验过的新鲜回执。running 时继续跟踪或按原运行标识幂等请求取消。取消请求不等于已取消。仅 succeeded、failed、cancelled 可结算，完成与取消竞态以实际终态为准。宿主去重并保护终态，失败后另行评估交接，禁止自动重派。

非零退出、输出异常、回执不匹配或无候选时停止相关操作并说明限制。不得将推荐当作实际执行结果。

project-tool --stdin --json 的 tool 为 resources。仅以宿主登记的一次性 jobId 调用 plan、start、query 或 cancel，可指定 nodeId。仅用户明确允许远端且登记允许时传 localOnly=false。仅支持已预置数据和任务的节点。禁止修改登记文件、传入端点或上传内容。断线后 query 对账，取消后继续核实终态。

节点查询和取消回执须原样返回 projectId、jobId、nodeId 和 runId。节点按同一运行标识幂等处理取消，明确受理时返回 accepted=true。宿主返回 cancelRequested 表示已登记意图，cancelAccepted 表示已受理，二者都不能证明已取消。受理后只查询，丢失应答时由宿主退避后按原标识重试。缺少归属或运行记录损坏时停止并对账。
