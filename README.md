# 三国杀 OL 工具箱同步服务端

这个服务为工具箱同步设置、账本和战绩，也能镜像 Lite 核心与插件更新。新实例从**私有模式**启动。私有模式面向自己或同组账号，服务器可以读取同步数据。公共模式允许多个用户分别绑定，工具箱先加密数据再上传，连接使用 HTTPS。公共模式默认允许绑定 10 个账号。

[正式版下载](https://github.com/Usernametoolongmaximumis39/sgs-ol-toolbox-sync-server/releases/latest) · [AI 助手操作手册](AGENTS.md) · [文档索引](llms.txt)

## 先选私有或公共

| 使用场景 | 同步地址 | 证书要求 |
| --- | --- | --- |
| 私有，工具箱和服务在同一台电脑 | `http://127.0.0.1:17429`（默认） | 无需证书或域名 |
| 私有，自己的其他设备跨机连接 | `http://客户端可达的IPv4或域名:新端口` | HTTP 无需证书。仅在可信网络使用 HTTP，传输未加密。选择 HTTPS 时才准备证书 |
| 公共，供多个用户分别绑定 | `https://sync.example.com:8888`（示例） | 需要可解析的域名和客户端信任的 TLS 证书，提交 PEM 完整证书链及配套私钥 |

跨设备访问或填写域名时，可以继续使用私有模式。只有确定要提供公共同步时，才进入[开启公共同步](#开启公共同步)并执行不可逆的模式转换。

## 一键安装

在**目标服务器**执行对应系统的命令。安装器下载并校验 GitHub 正式版运行包，放置专用 Node.js，设置开机启动。安装完成后保存终端显示的管理员密码。

首次安装会开启公网 HTTP 管理入口，默认使用 TCP 17431。若要从自己的电脑打开它，在云安全组和主机防火墙中只允许**操作者自己的公网 IP**访问这个端口。HTTP 登录流量未加密。

如果目标服务器下载 Node.js 较慢，可直接使用[通过镜像下载 Node.js](#通过镜像下载-nodejs)的命令。

### Ubuntu 或 Debian

适用 Ubuntu 22.04／24.04 LTS、Debian 12／13 等使用 systemd 的 x64 或 ARM64 主机。通过 SSH 登录服务器，使用有 sudo 权限的账号执行。下载命令需要 curl。

```sh
installer=$(mktemp)
curl -fL --retry 3 -o "$installer" https://github.com/Usernametoolongmaximumis39/sgs-ol-toolbox-sync-server/releases/latest/download/install-linux.sh &&
  sudo sh "$installer"
result=$?
rm -f "$installer"
test "$result" -eq 0
```

默认 systemd 服务为 `sgs-toolbox-sync.service`，程序目录为 `/opt/sgs-toolbox-sync`，数据目录为 `/var/lib/sgs-toolbox-sync`。

首次安装可向 `sudo sh "$installer"` 追加参数。`--host SERVER_PUBLIC_IP_OR_DNS` 限定 HTTP 管理网址中的主机名，填写域名或 IPv4。端口冲突时可指定三个不同的端口，例如 `--sync-port 18429 --admin-port 18430 --setup-port 18431`。`--setup-port` 控制公网 HTTP 管理端口。

### Windows Server

适用 x64 Windows Server 2019、2022 和 2025。在服务器上打开 **64 位管理员 PowerShell** 执行。

```powershell
$installer = Join-Path $env:TEMP ('sgs-install-' + [guid]::NewGuid() + '.ps1')
try {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/Usernametoolongmaximumis39/sgs-ol-toolbox-sync-server/releases/latest/download/install-windows.ps1' -OutFile $installer
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer
    if ($LASTEXITCODE) { throw "Installer failed (exit $LASTEXITCODE)" }
}
finally {
    Remove-Item -LiteralPath $installer -ErrorAction SilentlyContinue
}
```

默认计划任务名为 `sgs-toolbox-sync`，程序目录为 `%ProgramFiles%\sgs-toolbox-sync`，数据位于其下的 `data`。

首次安装可向 `-File $installer` 后追加 `-HostName 'SERVER_PUBLIC_IP_OR_DNS'`，限定 HTTP 管理网址中的域名或 IPv4。端口冲突时可指定 `-SyncPort 18429 -AdminPort 18430 -SetupPort 18431`。`-SetupPort` 控制公网 HTTP 管理端口。

如果需要添加 Windows 防火墙规则，在同一个管理员 PowerShell 中执行下面的命令。把 `YOUR_PUBLIC_CLIENT_IP` 和 `17431` 换成操作者公网 IP 和实际管理端口。云安全组也要放行同一个来源和端口。

```powershell
New-NetFirewallRule -DisplayName 'SGS HTTP admin' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 17431 -RemoteAddress 'YOUR_PUBLIC_CLIENT_IP'
```

### 通过镜像下载 Node.js

目标服务器到 `nodejs.org` 下载大文件较慢时，例如在中国大陆，可以直接运行下面对应系统的命令。这里从本仓库主分支获取支持镜像参数的安装脚本，服务端运行包仍取自 GitHub 正式版。安装器从 Node.js 官网下载 `SHASUMS256.txt`，用它校验镜像中的压缩包。镜像下载失败会回退官网，校验失败会停止安装。

Ubuntu／Debian

```sh
installer=$(mktemp)
curl -fL --retry 3 -o "$installer" https://raw.githubusercontent.com/Usernametoolongmaximumis39/sgs-ol-toolbox-sync-server/main/distribution/install-linux.sh &&
  sudo sh "$installer" --node-mirror https://npmmirror.com/mirrors/node
result=$?
rm -f "$installer"
test "$result" -eq 0
```

Windows Server 管理员 PowerShell

```powershell
$installer = Join-Path $env:TEMP ('sgs-install-' + [guid]::NewGuid() + '.ps1')
try {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Usernametoolongmaximumis39/sgs-ol-toolbox-sync-server/main/distribution/install-windows.ps1' -OutFile $installer
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -NodeMirror 'https://npmmirror.com/mirrors/node'
    if ($LASTEXITCODE) { throw "Installer failed (exit $LASTEXITCODE)" }
}
finally {
    Remove-Item -LiteralPath $installer -ErrorAction SilentlyContinue
}
```

目标服务器仍需能访问 GitHub 和 `nodejs.org` 的校验文件。镜像参数只影响 Node.js 压缩包下载。

## 第一次打开管理面板

打开安装输出中的 `HTTP admin link`。如果其中还是 `SERVER_PUBLIC_IP_OR_DNS`，换成云控制台里的服务器公网 IPv4 或域名。未显式指定主机名时，安装器会尝试用 ipify 查询公网 IPv4 来显示链接。

| 用途 | 默认地址或示例 | 凭据 |
| --- | --- | --- |
| 公网 HTTP 管理 | `http://服务器公网地址:17431/admin/` | 管理员密码。配置全新公共实例也可用首次设置码 |
| 本机应急管理 | `http://127.0.0.1:17430/admin/` | 管理员密码 |
| 初始私有同步 | `http://127.0.0.1:17429` | 工具箱生成四位配对码，由管理员签发绑定凭据 |
| 公共同步 | `https://sync.example.com:8888` | 在工具箱内绑定。换设备时用公共恢复凭据 |
| 公共实例的 HTTPS 管理 | `https://sync.example.com:8888/admin/` | 管理员密码 |

`First setup code` 自生成起有效 60 分钟，只用于通过公网 HTTP 给全新实例配置 HTTPS 和转公共。用 `Initial admin password` 登录可以管理私有配对、修改管理入口等。首次成功登录 HTTPS 后台会使设置码失效。HTTP 管理入口由「管理入口」中的开关控制。已有实例以保存的地址、端口和路径为准。

## 绑定私有服务器

1. 同机使用初始同步地址 `http://127.0.0.1:17429`。跨设备使用时，在管理页「网络设置」的「域名或 IP」栏填工具箱可以访问的服务器 IPv4 或域名，例如在内网用 `192.168.1.20`。填一个空闲的新同步端口，例如 `18429`。使用私有 HTTP 时保持「SSL 证书」关闭。保存后按[更换同步地址或端口](#更换同步地址或端口)检查连通性，再用新地址配对，例如 `http://192.168.1.20:18429`。
2. 在工具箱打开「管理 → 云同步 → 私有服务器 → 四位码」。如需填写自己的地址，展开「更改私有服务器地址」，填写同步地址，再点击「生成四位配对码」。
3. 在 5 分钟内把四位码填到服务端管理页的「私有配对」，点击「生成加密凭据」。把凭据粘回发起配对的工具箱，点击「同意并绑定私有服务器」。该凭据限用一次，有效 10 分钟。
4. 工具箱提示「私有服务器绑定成功」后，核对服务端的账号和设备。主账号建立后，新设备也可先登录同一个游戏主账号，再用管理页生成的「主账号绑定凭据」配对。该凭据限用一次，有效 15 分钟。

## 更换同步地址或端口

1. 先记录当前同步地址。新增或修改同步域名或 IPv4，或切换 HTTP／HTTPS，必须同时在「同步端口」填一个空闲的新端口。比如把仅本机的 `http://127.0.0.1:17429` 改为 `http://192.168.1.20:18429`。沿用旧端口会提示「更改域名或 HTTP／HTTPS 时，请填写一个新端口」（`new_port_required`）。同域名、同协议续签证书可以沿用当前端口。
2. 放行新同步端口，仅允许计划使用的客户端来源访问。云主机同时检查安全组和主机防火墙。保存后服务会监听候选端口，旧同步端口继续保留。从工具箱所在设备访问新地址的 `/health`，确认新监听可达。已有绑定时，旧地址要继续对工具箱可达，供它发现新地址。
3. 新实例在工具箱用新地址完成绑定。已有私有绑定时，在正常使用工具箱的设备上登录同一游戏账号并触发同步，让工具箱通过旧地址发现并认证新地址。公共客户端需完成一次对新地址的实际同步，例如首次绑定后拉取数据。外部同步地址需要从服务端以外的设备发起认证。`/health` 返回成功只验证连通性，管理页登录也不会启动切换计时。
4. 管理页显示「等待工具箱在新端口认证」时，旧端口会继续保留，等待无自动截止时间。首次有效认证后，管理页显示旧端口预计关闭时间。从这次认证起保留旧端口 60 分钟，随后新端口转正，旧监听释放。确认后再移除旧防火墙规则。候选地址填错时，可在管理页允许的情况下点「取消切换」再重设。

## 开启公共同步

1. 将同步域名的 DNS A 记录指向服务器公网 IPv4。取得该域名受信任的 PEM 完整证书链与对应私钥。在云安全组和主机防火墙放行独立的 HTTPS 同步端口，例如 TCP 8888。
2. 按正在使用的管理入口准备证书。通过本机应急页可以直接选择 PEM 文件。通过公网 HTTP 管理时，先在服务器的数据目录放好 `setup-fullchain.pem` 和 `setup-privkey.pem`，再到网页保存。下方命令采用默认实例名与路径。执行前替换证书源路径，自定义实例则同时替换数据目录和 Linux 服务账号。

   Ubuntu／Debian

   ```sh
   sudo install -o sgs-toolbox-sync -g sgs-toolbox-sync -m 600 /path/to/fullchain.pem /var/lib/sgs-toolbox-sync/setup-fullchain.pem
   sudo install -o sgs-toolbox-sync -g sgs-toolbox-sync -m 600 /path/to/privkey.pem /var/lib/sgs-toolbox-sync/setup-privkey.pem
   ```

   Windows Server 管理员 PowerShell

   ```powershell
   $data = Join-Path $env:ProgramFiles 'sgs-toolbox-sync\data'
   Copy-Item -LiteralPath 'C:\path\to\fullchain.pem' -Destination (Join-Path $data 'setup-fullchain.pem')
   Copy-Item -LiteralPath 'C:\path\to\privkey.pem' -Destination (Join-Path $data 'setup-privkey.pem')
   ```

3. 在「网络设置」填写同步域名和不同于旧端口的 HTTPS **同步端口**，启用「SSL 证书」，点击「保存网络设置」。从服务器外访问 `https://同步域名:端口/health`。收到 HTTP 200 和 `"ok":true` 表示同步端口已走通，此时 `mode` 仍是 `private`。已有私有绑定可在准备历史时认证新端口。全新实例可以先转公共，再由首位已绑定的工具箱实际同步来确认新端口。端口何时转正见[更换同步地址或端口](#更换同步地址或端口)。
4. 已有私有历史时，用管理员密码管理实例。分别登录每个有历史的游戏账号，在工具箱「云同步」选择「准备转为公共模式」，等后台显示历史均已就绪。若有移除账号处于 30 天恢复期，先恢复账号或等待恢复期结束。全新实例可以直接进入下一步。
5. 展开「转为公共服务器」，输入 `转为公共` 并确认。转换会停用旧私有授权并清理服务在线使用的明文历史。这一步不可逆。所有已准备账号随后应在工具箱点击「启用已准备的公共连接」，并保存公共恢复凭据。
6. 再访问同步地址的 `/health`，确认 `mode` 是 `public`。此时可以打开 HTTPS 管理页，默认路径 `/admin/`，已改过路径就使用当前路径。浏览器信任证书后再用管理员密码登录。使用文件配置证书的实例验证完成后，可以删除第 2 步复制的两份临时 PEM。
7. 默认向新用户分发同步地址，例如 `https://sync.example.com:8888`。开启管理页「使用一次性邀请码」后，点击「生成一次性邀请码」并把码发给新用户。用户在工具箱「管理 → 云同步 → 公共服务器」粘贴地址或邀请码。使用邀请码需要支持此功能的工具箱版本。邀请码可以不限量生成，成功绑定后用掉一份。账号名额已满时，未用的码可等名额释放后再用。
8. 后台按用户码统计名额。管理员可将上限设为 0 暂停新增账号。已登记用户码的账号仍可直接用 HTTPS 地址和端口绑定更多设备，各设备独立存储并共用一个账号名额。需要接续原设备的历史时，使用原设备的公共恢复凭据。恢复凭据含写入授权。旧绑定可从「补登或更新后台账号资料」登记。
9. 公共分享默认开启，可在后台关闭。接收人打开 HTTPS 分享链接并输入六位查看码即可在浏览器查看账本流水与战绩，无需登录游戏。通过该网页查看需要信任服务器提供的页面代码。仍可在工具箱使用分享凭据和查看码。请分开发送链接和六位码。

「管理邀请码」可以筛选已使用和未使用的码，也可粘贴完整邀请码查询。已使用的码显示绑定时的用户码、昵称和使用时间。未使用的码可以在后台删除，删除后立即失效。升级后生成的码可在使用前重新查看。升级前的未使用码可凭原码查询，仍可以绑定。升级前已使用的码没有可恢复的历史。

## 关闭 HTTP 管理或更换路径

1. 使用管理员密码打开「管理入口」。关闭「允许公网 HTTP 管理」后点击「保存管理入口」，HTTP 管理端口随即停止接受新连接。
2. 更换「公网管理路径」时可以填写 `/control/`。路径由一个 1–32 字符的片段组成，以小写字母开头，其余字符可用小写字母、数字、下划线或连字符。`health`、`ledger`、`updates`、`v1`、`v2` 为保留名称。保存后公网 HTTP 和 HTTPS 管理都使用新路径。本机应急继续用 `/admin/`。
3. 若修改 HTTP 管理端口，同步调整云安全组和主机防火墙的规则。在新地址验证登录。需要修复路径或重新开启公网 HTTP 时，登录 HTTPS 管理页或回到本机应急页。需要浏览器访问但服务器没有桌面时，支持 SSH 的主机可转发应急端口。

下面的 SSH 命令在操作者电脑上运行。将 `USER@SERVER` 替换为自己的服务器登录地址，然后保持 SSH 会话打开，在本机浏览器访问 `http://127.0.0.1:17430/admin/`。自定义应急端口时，将命令两处端口和浏览器网址一起替换。

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17430:127.0.0.1:17430 USER@SERVER
```

## 修改或重置管理员密码

**知道当前密码**时，在管理页「管理员密码」填写当前密码和新密码，点击「保存密码」。新密码为 8–128 字符，至少包含一个英文字母和一个数字。保存后用新密码重新登录。

**忘记密码**时，在原实例所在的服务器执行对应命令。重置会短暂重启服务，保留账号、证书和同步数据，终端会显示新密码。

Ubuntu／Debian

```sh
sudo /opt/sgs-toolbox-sync/reset-admin-password
```

Windows Server 管理员 PowerShell

```powershell
$maintenance = Join-Path $env:ProgramFiles 'sgs-toolbox-sync\install-windows.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $maintenance -ResetPassword
```

如果安装时指定了自定义服务名，Linux 使用该实例目录下的重置脚本。Windows 使用对应目录下的脚本，并追加 `-ServiceName 实际任务名`。手动部署需要先停止服务，用原运行账号执行 `node tools/appearance-sync.mjs --data-dir /path/to/data --reset-admin-password`，再启动服务。`--data-dir` 必须填写当前实例实际使用的目录。

## 检查服务和定位故障

| 现象 | 依次检查 |
| --- | --- |
| 管理页打不开 | 先在服务器访问应急管理地址，应返回登录页。应急页正常时，继续检查公网地址、保存的管理路径、监听端口、云安全组和主机防火墙。 |
| 首次设置码无法登录 | 核对是否正在访问公网 HTTP 管理页，以及设置码是否已超时或已用 HTTPS 登录过。日常管理使用管理员密码。 |
| HTTPS 没有打开或证书不受信 | 查 DNS 是否指向正确的服务器、同步端口是否放行、证书是否覆盖该域名并提供完整证书链。用同步地址的 `/health` 验证。 |
| HTTPS 的 `/health` 能访问，管理页打不开 | 检查 `mode` 是否为 `public`，管理路径是否修改过。手动启动的实例还要核对是否启用了 `--https-admin`。 |
| 保存域名或协议时提示 `new_port_required` | 选一个与当前同步端口不同且空闲的端口，检查管理端口、现有监听和防火墙。 |
| 新端口 `/health` 正常，后台一直等待认证 | 在实际工具箱上完成绑定或触发同步。外部地址从另一台设备验证。后台出现旧端口关闭时间，表示 60 分钟保留期已经开始。 |
| 服务端升级后能登录，但工具箱不能同步 | 从工具箱所在网络检查同步地址的 `/health`，再用已绑定的账号验证实际上传和拉取。 |

Ubuntu／Debian 的只读检查

```sh
systemctl status sgs-toolbox-sync.service --no-pager
sudo journalctl -u sgs-toolbox-sync.service -n 50 --no-pager
curl -fsS http://127.0.0.1:17430/admin/ >/dev/null
```

Windows Server 的只读检查

```powershell
Get-ScheduledTask -TaskName 'sgs-toolbox-sync' | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName 'sgs-toolbox-sync'
curl.exe -fsS 'http://127.0.0.1:17430/admin/' -o NUL
```

`/health` 在**同步地址**上返回服务状态。公网 HTTP 管理端口和本机应急端口用管理页验证。`/health` 成功只说明同步服务在响应，账号权限与数据同步还要通过工具箱确认。

## 更新服务端

- **Ubuntu／Debian 一键安装实例**在管理页打开「服务端自更新」，依次点击「检查更新」和「安装更新」。systemd 定时任务自动检查可用版本，安装由管理员发起。更新会短暂重启，启动检查失败会尝试回退到上一版。已有 Linux 实例重跑安装器会保留已安装版本。
- **Windows Server 一键安装实例**在原服务器重新执行 Windows 安装命令。自定义任务名须再次传入 `-ServiceName 实际任务名`。安装器沿用已保存的端口，保留密码和数据。新任务启动检查失败时，安装器尝试恢复上一版任务。
- **手动部署实例**按原部署方式替换程序版本。使用原数据目录和原启动参数。安装方式、服务名或实际数据目录不确定时，先查看运行进程或服务定义。Linux 手动实例只有配置了 systemd 更新器才有「安装更新」功能。

完成后在管理页核对「服务端自更新」显示的当前版本，并检查应急管理页、同步地址的 `/health` 和已绑定客户端。「更新镜像」控制工具箱客户端的 Lite 核心与插件包下载，「服务端自更新」管理当前服务进程的版本。

## 从源码运行

在独立服务端仓库根目录使用 Node.js 22.13 或更新版本。下面的命令适合在本机启动，默认数据目录是当前目录下的 `data/appearance-sync`。

```sh
npm ci
npm start
```

首次手动启动生成的登录凭据位于数据目录下的 `admin-token`。它可能是初始凭据，也可能是安装或改密后写入的散列。若文件是散列且忘记密码，使用重置流程。默认从 `http://127.0.0.1:17430/admin/` 管理。

- 需要首次开启公网 HTTP 管理时，可加 `npm start -- --http-admin`。已保存的管理入口配置优先。
- 手动部署允许跨设备私有同步时加 `--private-network`。公网公共同步需要 `--public-network`；还要提供公共 HTTPS 管理页时，加 `--https-admin`。这些选项允许对应监听，仍须在管理页设置同步地址。
- 手动配置 Linux 自更新需要已有 systemd 服务、root 所有的安装根目录和 `current/server-version.json`，以及由非 root 服务用户拥有的数据目录。以 root 运行 `sh distribution/install-updater.sh INSTALL_ROOT DATA_DIR SERVICE_NAME ADMIN_PORT`，把输出的更新目录作为服务启动参数 `--server-update-dir` 的值。

## 接管观星

管理页「自助观星 → 接管观星」默认开启。核心 0.6.213 起，符合条件的已绑定工具箱通过同步服务器读取观星报表。服务端匿名读取观星站并共享缓存，保留原报表更新时间。关闭后客户端下一次读取会恢复直连观星站。微端连接私有 HTTP 服务时，需要支持该请求的微端接入层。[观星站](https://gx.95chong.cn/)

## 增量同步

首次下载完整备份后，支持增量同步的客户端会记下已读到的位置，之后按游标拉取账本、战绩和设置的变化。增量拉取不消耗完整备份的下载额度。完整备份每台设备的每个账号每小时最多下载一次。私有或公共模式都支持。旧私有实例的历史在升级后导入 SQLite，原有历史文件作为迁移备份保留。
