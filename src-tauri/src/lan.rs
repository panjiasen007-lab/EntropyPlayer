//! 局域网媒体：WebDAV / SMB 服务器浏览、流式播放代理。
//!
//! 设计要点：
//! - 远程文件通过本机 HTTP 代理暴露给 FFmpeg（`http://127.0.0.1:port/<token>`），
//!   代理支持 Range，因此拖动进度条 / 跳转与本地文件一致；
//! - WebDAV 直接转发 Range 请求；SMB 由独立 tokio 线程上的 `smb2` 客户端按偏移读取；
//! - 服务器配置持久化到应用数据目录的 `lan_servers.json`，每台服务器互相独立。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};

const PROXY_READ_CHUNK: usize = 512 * 1024;

/// 一台局域网媒体服务器。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LanServer {
    pub id: String,
    pub name: String,
    /// `webdav` / `webdavs` / `smb`
    pub protocol: String,
    pub host: String,
    pub port: u16,
    /// WebDAV：根路径；SMB：`共享名/子目录`
    pub path: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

/// 浏览条目。
#[derive(Clone, Debug, Serialize)]
pub struct LanEntry {
    pub name: String,
    /// 相对服务器根的路径（用于继续浏览 / 播放）
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Clone)]
enum ProxyTarget {
    WebDav { server: LanServer, path: String },
    Smb { server: LanServer, path: String },
    Local { path: PathBuf },
}

enum SmbCmd {
    List {
        server: LanServer,
        path: String,
        reply: mpsc::Sender<Result<Vec<LanEntry>, String>>,
    },
    /// 列出某台 SMB 主机上的共享（无需先保存服务器，用于局域网发现）。
    Shares {
        host: String,
        port: u16,
        username: String,
        password: String,
        reply: mpsc::Sender<Result<Vec<(String, String)>, String>>,
    },
    Open {
        server: LanServer,
        path: String,
        reply: mpsc::Sender<Result<(u64, u64), String>>,
    },
    Read {
        handle: u64,
        offset: u64,
        len: u64,
        reply: mpsc::Sender<Result<Vec<u8>, String>>,
    },
    Close {
        handle: u64,
    },
}

struct LanRuntime {
    data_dir: PathBuf,
    servers: Mutex<Vec<LanServer>>,
    streams: Mutex<HashMap<String, ProxyTarget>>,
    proxy_port: u16,
    smb_tx: mpsc::Sender<SmbCmd>,
}

static LAN: OnceLock<Arc<LanRuntime>> = OnceLock::new();
static TOKEN: AtomicU64 = AtomicU64::new(1);

fn runtime() -> Option<&'static Arc<LanRuntime>> {
    LAN.get()
}

/// 初始化局域网媒体运行时（启动代理与 SMB 工作线程）。
pub fn init(data_dir: PathBuf) {
    if LAN.get().is_some() {
        return;
    }
    let servers = load_servers(&data_dir);
    let smb_tx = spawn_smb_worker();
    let proxy_port = match start_proxy() {
        Ok(port) => port,
        Err(error) => {
            eprintln!("[lan] 本地流代理启动失败：{error}");
            0
        }
    };
    let runtime = Arc::new(LanRuntime {
        data_dir,
        servers: Mutex::new(servers),
        streams: Mutex::new(HashMap::new()),
        proxy_port,
        smb_tx,
    });
    let _ = LAN.set(runtime);
}

fn servers_file(data_dir: &PathBuf) -> PathBuf {
    data_dir.join("lan_servers.json")
}

fn load_servers(data_dir: &PathBuf) -> Vec<LanServer> {
    let Ok(raw) = std::fs::read_to_string(servers_file(data_dir)) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<LanServer>>(&raw).unwrap_or_default()
}

fn save_servers(data_dir: &PathBuf, servers: &[LanServer]) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let raw = serde_json::to_string_pretty(servers).map_err(|error| error.to_string())?;
    std::fs::write(servers_file(data_dir), raw).map_err(|error| error.to_string())
}

/// 服务器列表 JSON（密码不返回给前端，避免日志 / 截图泄露）。
pub fn servers_json() -> String {
    let Some(runtime) = runtime() else {
        return "{\"ok\":true,\"servers\":[]}".into();
    };
    let servers = runtime
        .servers
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let items: Vec<String> = servers
        .iter()
        .map(|server| {
            format!(
                "{{\"id\":{},\"name\":{},\"protocol\":{},\"host\":{},\"port\":{},\"path\":{},\"username\":{},\"hasPassword\":{}}}",
                json(&server.id),
                json(&server.name),
                json(&server.protocol),
                json(&server.host),
                server.port,
                json(&server.path),
                json(&server.username),
                !server.password.is_empty()
            )
        })
        .collect();
    format!("{{\"ok\":true,\"servers\":[{}]}}", items.join(","))
}

/// 新增 / 更新服务器，并立即列一次根目录验证连通性。
pub fn add_server(payload: &str) -> Result<LanServer, String> {
    #[derive(Deserialize)]
    struct Payload {
        id: Option<String>,
        name: String,
        protocol: String,
        host: String,
        #[serde(default)]
        port: u16,
        #[serde(default)]
        path: String,
        #[serde(default)]
        username: String,
        // 编辑时留空表示沿用原密码
        #[serde(default)]
        password: String,
    }
    let payload: Payload = serde_json::from_str(payload).map_err(|error| error.to_string())?;
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    let protocol = payload.protocol.trim().to_lowercase();
    let host = payload
        .host
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_end_matches('/')
        .to_string();
    if host.is_empty() {
        return Err("请填写服务器地址".into());
    }
    let default_port = match protocol.as_str() {
        "smb" => 445,
        "webdavs" => 443,
        _ => 80,
    };
    let port = if payload.port == 0 { default_port } else { payload.port };
    let id = payload
        .id
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("lan-{}", TOKEN.fetch_add(1, Ordering::SeqCst)));
    let mut servers = runtime
        .servers
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let existing = servers.iter().find(|server| server.id == id).cloned();
    let password = if payload.password.is_empty() {
        existing
            .as_ref()
            .map(|server| server.password.clone())
            .unwrap_or_default()
    } else {
        payload.password
    };
    let server = LanServer {
        id,
        name: if payload.name.trim().is_empty() {
            host.clone()
        } else {
            payload.name.trim().to_string()
        },
        protocol,
        host,
        port,
        path: payload.path.trim().trim_matches('/').to_string(),
        username: payload.username.trim().to_string(),
        password,
    };
    // 连接测试：列一次根目录，失败直接把原因返回给界面。
    list_entries(&server, "")?;
    if let Some(slot) = servers.iter_mut().find(|item| item.id == server.id) {
        *slot = server.clone();
    } else {
        servers.push(server.clone());
    }
    save_servers(&runtime.data_dir, &servers)?;
    Ok(server)
}

/// 删除服务器。
pub fn remove_server(id: &str) -> Result<(), String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    let mut servers = runtime
        .servers
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    servers.retain(|server| server.id != id);
    save_servers(&runtime.data_dir, &servers)
}

fn find_server(id: &str) -> Result<LanServer, String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    let servers = runtime
        .servers
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    servers
        .iter()
        .find(|server| server.id == id)
        .cloned()
        .ok_or_else(|| "服务器不存在，请重新添加".to_string())
}

/// 浏览目录。
pub fn list(server_id: &str, path: &str) -> Result<Vec<LanEntry>, String> {
    let server = find_server(server_id)?;
    list_entries(&server, path)
}

fn list_entries(server: &LanServer, path: &str) -> Result<Vec<LanEntry>, String> {
    match server.protocol.as_str() {
        "smb" => smb_list(server, path),
        _ => webdav_list(server, path),
    }
}

/* ---------------- WebDAV ---------------- */

fn webdav_scheme(server: &LanServer) -> &'static str {
    if server.protocol == "webdavs" {
        "https"
    } else {
        "http"
    }
}

fn webdav_url(server: &LanServer, path: &str) -> String {
    let base = server.path.trim_matches('/');
    let relative = path.trim_matches('/');
    let mut url = format!("{}://{}:{}", webdav_scheme(server), server.host, server.port);
    if !base.is_empty() {
        url.push('/');
        url.push_str(&encode_path(base));
    }
    if !relative.is_empty() {
        url.push('/');
        url.push_str(&encode_path(relative));
    }
    if !url.ends_with('/') {
        url.push('/');
    }
    url
}

fn auth_header(server: &LanServer) -> Option<String> {
    if server.username.is_empty() && server.password.is_empty() {
        return None;
    }
    let raw = format!("{}:{}", server.username, server.password);
    Some(format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
    ))
}

fn webdav_list(server: &LanServer, path: &str) -> Result<Vec<LanEntry>, String> {
    let url = webdav_url(server, path);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(6))
        .timeout(Duration::from_secs(15))
        .build();
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>"#;
    let mut request = agent
        .request("PROPFIND", &url)
        .set("Depth", "1")
        .set("Content-Type", "application/xml; charset=utf-8");
    if let Some(auth) = auth_header(server) {
        request = request.set("Authorization", &auth);
    }
    let response = request.send_string(body).map_err(|error| match error {
        ureq::Error::Status(code, _) => format!("服务器返回 {code}（请检查地址 / 账号密码）"),
        ureq::Error::Transport(transport) => format!("连接失败：{transport}"),
    })?;
    let xml = response.into_string().map_err(|error| error.to_string())?;
    let current_name = decode_path(path.trim_matches('/').rsplit('/').next().unwrap_or_default());
    let self_path = normalize_url_path(&url);
    let mut entries = Vec::new();
    for block in tag_blocks(&xml, "response") {
        let href = first_tag(&block, "href").unwrap_or_default();
        if href.is_empty() {
            continue;
        }
        // PROPFIND Depth 1 会带回请求目录自身：按 href 路径精确跳过，
        // 不能只比名字（根目录时名字与相对路径不同，会把根挂成一个子文件夹）。
        if normalize_url_path(&href) == self_path {
            continue;
        }
        let name = decode_path(href.trim_end_matches('/').rsplit('/').next().unwrap_or_default());
        if name.is_empty() || name == current_name {
            continue;
        }
        let is_dir = block.to_lowercase().contains("collection");
        let size = first_tag(&block, "getcontentlength")
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let child = if path.trim_matches('/').is_empty() {
            name.clone()
        } else {
            format!("{}/{}", path.trim_matches('/'), name)
        };
        entries.push(LanEntry {
            name,
            path: child,
            is_dir,
            size,
        });
    }
    sort_entries(&mut entries);
    Ok(entries)
}

fn first_tag(xml: &str, name: &str) -> Option<String> {
    tag_blocks(xml, name).into_iter().next()
}

/// 提取同名标签（忽略命名空间前缀）的内容。WebDAV 响应结构简单，
/// 这里用轻量扫描，避免为解析 XML 引入额外依赖。
fn tag_blocks(xml: &str, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some((_tag_start, tag_end, tag_name, self_closing)) = next_tag(xml, cursor) {
        cursor = tag_end + 1;
        let local = tag_name.rsplit(':').next().unwrap_or(tag_name);
        if !local.eq_ignore_ascii_case(name) {
            continue;
        }
        if self_closing {
            out.push(String::new());
            continue;
        }
        let close = format!("</{tag_name}>");
        let rest = &xml[tag_end + 1..];
        let lower = rest.to_lowercase();
        let Some(close_rel) = lower.find(&close.to_lowercase()) else {
            continue;
        };
        out.push(strip_cdata(rest[..close_rel].trim()));
        cursor = tag_end + 1 + close_rel + close.len();
    }
    out
}

/// 返回 (开始 '<' 的位置, '>' 的位置, 标签名, 是否自闭合)。
fn next_tag(xml: &str, from: usize) -> Option<(usize, usize, &str, bool)> {
    let start = xml[from..].find('<').map(|offset| from + offset)?;
    let end = xml[start..].find('>').map(|offset| start + offset)?;
    let raw = xml[start + 1..end].trim();
    if raw.is_empty() || raw.starts_with('!') || raw.starts_with('?') || raw.starts_with('/') {
        return next_tag(xml, end + 1);
    }
    let self_closing = raw.ends_with('/');
    let name = raw
        .trim_end_matches('/')
        .split_whitespace()
        .next()
        .unwrap_or_default();
    Some((start, end, name, self_closing))
}

fn strip_cdata(value: &str) -> String {
    let mut out = value.to_string();
    if out.starts_with("<![CDATA[") && out.ends_with("]]>") {
        out = out[9..out.len() - 3].to_string();
    }
    out.trim().to_string()
}

fn sort_entries(entries: &mut [LanEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

/* ---------------- SMB ---------------- */

fn spawn_smb_worker() -> mpsc::Sender<SmbCmd> {
    let (tx, rx) = mpsc::channel::<SmbCmd>();
    std::thread::Builder::new()
        .name("entropy-smb".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    eprintln!("[lan] SMB 运行时创建失败：{error}");
                    return;
                }
            };
            let mut clients: HashMap<String, (smb2::SmbClient, smb2::Tree, String)> = HashMap::new();
            let mut readers: HashMap<u64, smb2::FileReader> = HashMap::new();
            let mut handles: u64 = 0;
            while let Ok(command) = rx.recv() {
                match command {
                    SmbCmd::Shares {
                        host,
                        port,
                        username,
                        password,
                        reply,
                    } => {
                        let result = runtime.block_on(async {
                            let address = format!("{host}:{port}");
                            let mut client =
                                connect_smb(&address, &username, &password).await?;
                            let shares = client
                                .list_shares()
                                .await
                                .map_err(|error| format!("读取共享列表失败：{error}"))?;
                            Ok::<Vec<(String, String)>, String>(
                                shares
                                    .into_iter()
                                    .filter(|share| !share.name.ends_with('$'))
                                    .map(|share| (share.name, share.comment))
                                    .collect(),
                            )
                        });
                        let _ = reply.send(result);
                    }
                    SmbCmd::List { server, path, reply } => {
                        let result = runtime.block_on(async {
                            ensure_smb_client(&mut clients, &server).await?;
                            let entry = clients.get_mut(&server.id).unwrap();
                            let relative = smb_relative(&server, &path);
                            let first = entry.0.list_directory(&mut entry.1, &relative).await;
                            // 共享根目录的空路径与 "." 并非所有服务器都接受：失败时互换重试。
                            let listed = match first {
                                Ok(entries) => Ok(entries),
                                Err(error) => {
                                    let alternate = if relative.is_empty() {
                                        Some(".")
                                    } else if relative == "." {
                                        Some("")
                                    } else {
                                        None
                                    };
                                    match alternate {
                                        Some(alternate) => {
                                            entry.0.list_directory(&mut entry.1, alternate).await
                                        }
                                        None => Err(error),
                                    }
                                }
                            };
                            let entries = listed.map_err(|error| error.to_string())?;
                            Ok::<Vec<LanEntry>, String>(
                                entries
                                    .into_iter()
                                    .filter(|entry| entry.name != "." && entry.name != "..")
                                    .map(|entry| {
                                        let child = if path.trim_matches('/').is_empty() {
                                            entry.name.clone()
                                        } else {
                                            format!("{}/{}", path.trim_matches('/'), entry.name)
                                        };
                                        LanEntry {
                                            name: entry.name,
                                            path: child,
                                            is_dir: entry.is_directory,
                                            size: entry.size,
                                        }
                                    })
                                    .collect(),
                            )
                        });
                        match result {
                            Ok(mut entries) => {
                                sort_entries(&mut entries);
                                let _ = reply.send(Ok(entries));
                            }
                            Err(error) => {
                                clients.remove(&server.id);
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    SmbCmd::Open { server, path, reply } => {
                        let result = runtime.block_on(async {
                            ensure_smb_client(&mut clients, &server).await?;
                            let entry = clients.get_mut(&server.id).unwrap();
                            let relative = smb_relative(&server, &path);
                            entry
                                .0
                                .open_file_reader(&entry.1, &relative)
                                .await
                                .map_err(|error| error.to_string())
                        });
                        match result {
                            Ok(reader) => {
                                let size = reader.size();
                                handles += 1;
                                readers.insert(handles, reader);
                                let _ = reply.send(Ok((handles, size)));
                            }
                            Err(error) => {
                                clients.remove(&server.id);
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    SmbCmd::Read {
                        handle,
                        offset,
                        len,
                        reply,
                    } => {
                        let Some(reader) = readers.get(&handle) else {
                            let _ = reply.send(Err("SMB 文件句柄已失效".into()));
                            continue;
                        };
                        let result = runtime.block_on(reader.read_at(offset, len));
                        let _ = reply.send(result.map_err(|error| error.to_string()));
                    }
                    SmbCmd::Close { handle } => {
                        if let Some(reader) = readers.remove(&handle) {
                            let _ = runtime.block_on(reader.close());
                        }
                    }
                }
            }
        })
        .expect("SMB 工作线程启动失败");
    tx
}

/// 连接 SMB 并打开共享。`server.path` 的第一段是共享名。
async fn ensure_smb_client(
    clients: &mut HashMap<String, (smb2::SmbClient, smb2::Tree, String)>,
    server: &LanServer,
) -> Result<(), String> {
    if clients.contains_key(&server.id) {
        return Ok(());
    }
    let (share, _) = split_share(&server.path);
    if share.is_empty() {
        return Err("SMB 服务器需要填写共享名（例如 Music）".into());
    }
    let address = format!("{}:{}", server.host, server.port);
    let mut client = tokio::time::timeout(
        Duration::from_secs(10),
        connect_smb(&address, &server.username, &server.password),
    )
    .await
    .map_err(|_| "连接 SMB 服务器超时".to_string())??;
    let tree = client
        .connect_share(&share)
        .await
        .map_err(|error| format!("打开共享 {share} 失败：{error}"))?;
    clients.insert(server.id.clone(), (client, tree, share));
    Ok(())
}

/// 连接 SMB 会话。用户名为空表示「无需密码的共享」：
/// 先按匿名空会话（smbclient -N）尝试，再退回命名 guest 账号，
/// 因为 Windows / Samba 对这两种登录的放行策略并不一致。
async fn connect_smb(address: &str, username: &str, password: &str) -> Result<smb2::SmbClient, String> {
    let attempts: Vec<(&str, &str)> = if username.trim().is_empty() {
        vec![("", ""), ("guest", ""), ("Guest", "")]
    } else {
        vec![(username, password)]
    };
    let mut last = String::from("连接 SMB 服务器失败");
    for (user, pass) in attempts {
        match smb2::connect(address, user, pass).await {
            Ok(client) => return Ok(client),
            Err(error) => last = format!("连接 SMB 服务器失败：{error}"),
        }
    }
    Err(last)
}

/// 列出某台 SMB 主机上的共享（局域网发现用，无需预先保存服务器）。
pub fn smb_shares(host: &str, port: u16, username: &str, password: &str) -> Result<Vec<(String, String)>, String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    let (tx, rx) = mpsc::channel();
    runtime
        .smb_tx
        .send(SmbCmd::Shares {
            host: host.to_string(),
            port,
            username: username.to_string(),
            password: password.to_string(),
            reply: tx,
        })
        .map_err(|_| "SMB 工作线程已退出".to_string())?;
    rx.recv_timeout(Duration::from_secs(20))
        .map_err(|_| "读取共享列表超时".to_string())?
}

fn split_share(path: &str) -> (String, String) {
    let trimmed = path.trim_matches('/');
    let mut parts = trimmed.splitn(2, '/');
    let share = parts.next().unwrap_or_default().to_string();
    let root = parts.next().unwrap_or_default().to_string();
    (share, root)
}

/* ---------------- 快速添加：协议识别与目录收集 ---------------- */

/// 快速添加的探测结果。
#[derive(Clone, Debug, Serialize)]
pub struct ProbeCandidate {
    /// `smb` / `webdav`
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub path: String,
    pub shares: Vec<String>,
    pub note: String,
}

/// 音频扩展名（与前端白名单保持一致）。
fn is_audio_name(name: &str) -> bool {
    let ext = name.rsplit('.').next().unwrap_or_default().to_lowercase();
    matches!(
        ext.as_str(),
        "flac" | "wav" | "aiff" | "aif" | "ape" | "wv" | "dsf" | "dff" | "dxd"
            | "mp3" | "m4a" | "aac" | "ogg" | "opus" | "wma" | "tta" | "mpc"
    )
}

fn tcp_open(host: &str, port: u16, timeout_ms: u64) -> bool {
    let Ok(addr) = format!("{host}:{port}").parse::<std::net::SocketAddr>() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)).is_ok()
}

/// 主机连通性诊断：路由是否可达 + 关键端口能否建连，用于「添加服务器」失败时给出可读原因。
pub fn diagnose(host: &str) -> Vec<(String, bool, String)> {
    let host = host.trim();
    let mut out: Vec<(String, bool, String)> = Vec::new();
    if host.is_empty() {
        return vec![("地址".into(), false, "请填写服务器地址".into())];
    }
    match std::net::UdpSocket::bind("0.0.0.0:0").and_then(|socket| socket.connect((host, 9))) {
        Ok(_) => out.push(("网络".into(), true, "存在到该地址的路由".into())),
        Err(error) => out.push(("网络".into(), false, format!("无可用路由：{error}"))),
    }
    for (label, port) in [
        ("SMB 445", 445u16),
        ("HTTP 80", 80),
        ("LMS 9000", 9000),
        ("WebDAV 5005", 5005),
    ] {
        let started = std::time::Instant::now();
        let Ok(addr) = format!("{host}:{port}").parse::<std::net::SocketAddr>() else {
            continue;
        };
        match TcpStream::connect_timeout(&addr, Duration::from_millis(2500)) {
            Ok(_) => out.push((
                label.to_string(),
                true,
                format!("可连接 · {} ms", started.elapsed().as_millis()),
            )),
            Err(error) => out.push((label.to_string(), false, format!("{error}"))),
        }
    }
    out
}

/// 解析用户输入：支持 IP / 主机名 / `smb://host/share` / `http(s)://host:port/path`。
fn parse_probe_input(input: &str) -> (String, String, String, u16) {
    let trimmed = input.trim();
    let mut scheme = String::new();
    let mut rest = trimmed;
    for prefix in ["smb://", "http://", "https://"] {
        if trimmed.to_lowercase().starts_with(prefix) {
            scheme = prefix.trim_end_matches("://").to_string();
            rest = &trimmed[prefix.len()..];
            break;
        }
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], rest[index + 1..].to_string()),
        None => (rest, String::new()),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|ch| ch.is_ascii_digit()) && !port.is_empty() => {
            (host.to_string(), port.parse::<u16>().unwrap_or(0))
        }
        _ => (authority.to_string(), 0),
    };
    (scheme, host, path.trim_matches('/').to_string(), port)
}

/// 快速添加：识别主机上可用的协议（SMB 共享 / WebDAV 根），无需手填端口与路径。
pub fn probe(input: &str, username: &str, password: &str) -> Result<Vec<ProbeCandidate>, String> {
    let (scheme, host, path, port) = parse_probe_input(input);
    if host.is_empty() {
        return Err("请填写服务器地址".into());
    }
    let mut candidates = Vec::new();
    let wants_smb = scheme != "http" && scheme != "https";
    let wants_http = scheme != "smb";
    if wants_smb {
        let smb_port = if port != 0 { port } else { 445 };
        if tcp_open(&host, smb_port, 2500) {
            let shares = smb_shares(&host, smb_port, username, password)
                .map(|list| list.into_iter().map(|(name, _)| name).collect::<Vec<_>>())
                .unwrap_or_default();
            let note = if shares.is_empty() {
                "无法列出共享，请尝试填写共享名或账号密码".to_string()
            } else {
                String::new()
            };
            candidates.push(ProbeCandidate {
                protocol: "smb".into(),
                host: host.clone(),
                port: smb_port,
                path: if path.is_empty() { String::new() } else { path.clone() },
                shares,
                note,
            });
        }
    }
    if wants_http {
        // WebDAV：先试输入里的端口 / 80 / 5005，用 PROPFIND 判定是否真的是 WebDAV。
        let ports: Vec<u16> = if port != 0 {
            vec![port]
        } else {
            vec![80, 5005, 8080]
        };
        for candidate_port in ports {
            if candidate_port == 443 {
                continue;
            }
            let base = if path.is_empty() {
                String::new()
            } else {
                format!("/{path}")
            };
            if webdav_alive(&host, candidate_port, &base, username, password) {
                candidates.push(ProbeCandidate {
                    protocol: "webdav".into(),
                    host: host.clone(),
                    port: candidate_port,
                    path: path.clone(),
                    shares: Vec::new(),
                    note: String::new(),
                });
                break;
            }
        }
    }
    Ok(candidates)
}

/// 用 Depth:0 的 PROPFIND 判断目标是否是 WebDAV 端点。
fn webdav_alive(host: &str, port: u16, path: &str, username: &str, password: &str) -> bool {
    let url = format!("http://{host}:{port}{path}/");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_millis(900))
        .timeout(Duration::from_secs(3))
        .build();
    let mut request = agent
        .request("PROPFIND", &url)
        .set("Depth", "0")
        .set("Content-Type", "application/xml; charset=utf-8");
    if !username.is_empty() || !password.is_empty() {
        let raw = format!("{username}:{password}");
        request = request.set(
            "Authorization",
            &format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(raw.as_bytes())
            ),
        );
    }
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#;
    match request.send_string(body) {
        Ok(response) => {
            let status = response.status();
            if status == 207 {
                return true;
            }
            if status == 200 {
                let text = response.into_string().unwrap_or_default();
                return text.to_lowercase().contains("multistatus");
            }
            false
        }
        Err(ureq::Error::Status(status, response)) => {
            if status == 207 {
                return true;
            }
            if status == 200 {
                let text = response.into_string().unwrap_or_default();
                return text.to_lowercase().contains("multistatus");
            }
            false
        }
        Err(_) => false,
    }
}

/// 递归收集目录下的音频文件（供「播放全部 / 加入队列」使用）。
pub fn collect_audio(server_id: &str, path: &str) -> Result<Vec<String>, String> {
    let server = find_server(server_id)?;
    let mut out: Vec<String> = Vec::new();
    let mut stack: Vec<(String, usize)> = vec![(path.trim_matches('/').to_string(), 0)];
    let mut visited = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        if visited > 500 || out.len() >= 3000 {
            break;
        }
        visited += 1;
        let Ok(entries) = list_entries(&server, &dir) else {
            continue;
        };
        for entry in entries {
            if entry.is_dir {
                if depth < 8 {
                    stack.push((entry.path, depth + 1));
                }
            } else if is_audio_name(&entry.name) {
                out.push(entry.path);
                if out.len() >= 3000 {
                    break;
                }
            }
        }
    }
    out.sort();
    Ok(out)
}

/// 浏览器路径 → SMB 共享内的相对路径。
fn smb_relative(server: &LanServer, path: &str) -> String {
    let (_, root) = split_share(&server.path);
    let mut relative = root.trim_matches('/').to_string();
    let path = path.trim_matches('/');
    if !path.is_empty() {
        if !relative.is_empty() {
            relative.push('/');
        }
        relative.push_str(path);
    }
    if relative.is_empty() {
        // 共享根目录：SMB2 的 CREATE 用空名称表示共享根；部分实现只认 "."，
        // 由调用方在失败时互换重试。
        String::new()
    } else {
        relative
    }
}

fn smb_list(server: &LanServer, path: &str) -> Result<Vec<LanEntry>, String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    let (tx, rx) = mpsc::channel();
    runtime
        .smb_tx
        .send(SmbCmd::List {
            server: server.clone(),
            path: path.to_string(),
            reply: tx,
        })
        .map_err(|_| "SMB 工作线程已退出".to_string())?;
    rx.recv_timeout(Duration::from_secs(20))
        .map_err(|_| "SMB 目录读取超时".to_string())?
}

/* ---------------- 流代理 ---------------- */

fn start_proxy() -> Result<u16, String> {
    let listener = TcpListener::bind("0.0.0.0:0").map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    std::thread::Builder::new()
        .name("entropy-lan-proxy".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                std::thread::spawn(move || handle_proxy(stream));
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(port)
}

/// 注册一个远程文件并返回可供 FFmpeg 读取的本机 URL。
pub fn prepare_stream(server_id: &str, path: &str) -> Result<String, String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    if runtime.proxy_port == 0 {
        return Err("本地流代理未启动".into());
    }
    let server = find_server(server_id)?;
    let target = if server.protocol == "smb" {
        ProxyTarget::Smb {
            server,
            path: path.to_string(),
        }
    } else {
        ProxyTarget::WebDav {
            server,
            path: path.to_string(),
        }
    };
    register_target(runtime, target)
}

/// 注册本地文件（DLNA 推流用）。
pub fn prepare_local_stream(path: PathBuf) -> Result<String, String> {
    let Some(runtime) = runtime() else {
        return Err("局域网模块未初始化".into());
    };
    if runtime.proxy_port == 0 {
        return Err("本地流代理未启动".into());
    }
    register_target(runtime, ProxyTarget::Local { path })
}

fn register_target(runtime: &LanRuntime, target: ProxyTarget) -> Result<String, String> {
    let token = format!("{:016x}", TOKEN.fetch_add(1, Ordering::SeqCst));
    runtime
        .streams
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(token.clone(), target);
    Ok(format!("http://127.0.0.1:{}/{}", runtime.proxy_port, token))
}

/// 本机在局域网中的 IPv4 地址（DLNA 推流时给渲染器使用）。
pub fn lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip().to_string())
}

/// 本机所有直连网段的 /24 前缀（用于局域网扫描）。
///
/// Android 上 `/proc/net/fib_trie` 是 root-only，但 `/proc/net/route` 可读：
/// 直接取「网关为 0」的直连路由，就能拿到 Wi-Fi / 蜂窝 / VPN 的全部网段，
/// 不再依赖默认路由（默认路由可能走蜂窝，导致扫不到 Wi-Fi 里的 NAS）。
pub fn local_prefixes() -> Vec<(u8, u8, u8)> {
    let mut prefixes: Vec<(u8, u8, u8)> = Vec::new();
    if let Ok(text) = std::fs::read_to_string("/proc/net/route") {
        for line in text.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 8 {
                continue;
            }
            let iface = fields[0];
            if iface == "lo" {
                continue;
            }
            let gateway = u32::from_str_radix(fields[2], 16).unwrap_or(1);
            if gateway != 0 {
                continue; // 只保留直连路由
            }
            let Some(destination) = parse_route_hex(fields[1]) else {
                continue;
            };
            let Some(mask) = parse_route_hex(fields[7]) else {
                continue;
            };
            if u32::from(mask) == 0 || destination.is_loopback() || destination.is_link_local() {
                continue;
            }
            // 统一收敛到 /24：家用局域网 /24 占绝大多数，超网也按 /24 扫。
            let base = u32::from(destination) & u32::from(mask) & 0xFFFF_FF00;
            let ip = std::net::Ipv4Addr::from(base);
            let octets = ip.octets();
            let key = (octets[0], octets[1], octets[2]);
            if !prefixes.contains(&key) {
                prefixes.push(key);
            }
        }
    }
    // 其它平台没有 /proc/net/route：退回默认路由地址的 /24。
    if prefixes.is_empty() {
        if let Some(local) = lan_ip() {
            let octets: Vec<u8> = local
                .split('.')
                .filter_map(|part| part.parse().ok())
                .collect();
            if octets.len() == 4 {
                prefixes.push((octets[0], octets[1], octets[2]));
            }
        }
    }
    // 192.168 优先，其次是 10. / 172.16-31，最后是其它网段（蜂窝等）。
    prefixes.sort_by_key(|(a, b, _)| {
        let rank = if *a == 192 && *b == 168 {
            0
        } else if *a == 10 {
            1
        } else if *a == 172 && (16..=31).contains(b) {
            2
        } else {
            3
        };
        (rank, *a, *b)
    });
    prefixes.dedup();
    prefixes.truncate(3);
    prefixes
}

/// `/proc/net/route` 的地址字段是小端十六进制（如 `0002000A` = 10.0.2.0）。
fn parse_route_hex(value: &str) -> Option<std::net::Ipv4Addr> {
    let raw = u32::from_str_radix(value, 16).ok()?;
    Some(std::net::Ipv4Addr::from(raw.swap_bytes()))
}

/* ---------------- 局域网发现 ---------------- */

/// 局域网扫描状态：逐台探测 445 端口，扫描过程中实时更新进度。
#[derive(Default)]
struct DiscoveryState {
    running: bool,
    scanned: u32,
    total: u32,
    subnet: String,
    /// 默认路由上的本机地址：被 VPN / 移动数据接管时可据此判断。
    local: String,
    hosts: Vec<String>,
    error: String,
}

static DISCOVERY: OnceLock<Arc<Mutex<DiscoveryState>>> = OnceLock::new();

fn discovery() -> &'static Arc<Mutex<DiscoveryState>> {
    DISCOVERY.get_or_init(|| Arc::new(Mutex::new(DiscoveryState::default())))
}

fn lock_discovery() -> std::sync::MutexGuard<'static, DiscoveryState> {
    discovery()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 开始扫描本机所在 /24 网段的 SMB 服务器；正在扫描时直接返回。
///
/// 扫描在后台线程进行，前端轮询 [`discover_status_json`] 拿进度与结果，
/// 这样界面上能看到「正在扫描 x/y」的过程，而不是等待一个无反馈的请求。
pub fn discover_start() -> Result<(), String> {
    let running = lock_discovery().running;
    if running {
        return Ok(());
    }
    // 枚举所有直连网段：Wi-Fi、VPN、蜂窝会同时存在，逐一扫描才能命中 NAS 所在网段。
    let subnets = local_prefixes();
    if subnets.is_empty() {
        return Err("无法获取本机局域网地址，请先连接 Wi-Fi".into());
    }
    let subnet_label = subnets
        .iter()
        .map(|(a, b, c)| format!("{a}.{b}.{c}.0/24"))
        .collect::<Vec<_>>()
        .join(" + ");
    let total = 254 * subnets.len() as u32;
    {
        let mut state = lock_discovery();
        state.running = true;
        state.scanned = 0;
        state.total = total;
        state.subnet = subnet_label;
        state.local = lan_ip().unwrap_or_default();
        state.hosts.clear();
        state.error.clear();
    }
    let state = discovery().clone();
    std::thread::Builder::new()
        .name("entropy-lan-discover".into())
        .spawn(move || {
            let mut jobs: Vec<(u8, u8, u8, u8)> = Vec::with_capacity(total as usize);
            for (a, b, c) in &subnets {
                for host in 1..=254u8 {
                    if *a == 127 || (*a == 169 && *b == 254) {
                        continue;
                    }
                    jobs.push((*a, *b, *c, host));
                }
            }
            let total = jobs.len() as u32;
            {
                let mut guard = state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.total = total;
            }
            let next = Arc::new(AtomicU32::new(0));
            let done = Arc::new(AtomicU32::new(0));
            let found = Arc::new(Mutex::new(Vec::<String>::new()));
            let mut workers = Vec::with_capacity(48);
            for _ in 0..48 {
                let next = next.clone();
                let done = done.clone();
                let found = found.clone();
                let state = state.clone();
                let jobs = jobs.clone();
                workers.push(std::thread::spawn(move || loop {
                    let index = next.fetch_add(1, Ordering::SeqCst) as usize;
                    if index >= jobs.len() {
                        break;
                    }
                    let (a, b, c, host) = jobs[index];
                    if let Ok(addr) = format!("{a}.{b}.{c}.{host}:445").parse::<std::net::SocketAddr>() {
                        // 445 能建立 TCP 连接即视为 SMB 服务器。
                        if TcpStream::connect_timeout(&addr, Duration::from_millis(600)).is_ok() {
                            found
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .push(format!("{a}.{b}.{c}.{host}"));
                        }
                    }
                    let scanned = done.fetch_add(1, Ordering::SeqCst) + 1;
                    let mut guard = state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.scanned = scanned;
                    let mut list = found
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    list.sort();
                    guard.hosts = list;
                }));
            }
            for worker in workers {
                let _ = worker.join();
            }
            state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .running = false;
        })
        .map_err(|error| format!("扫描线程启动失败：{error}"))?;
    Ok(())
}

/// 扫描状态 JSON：前端每 400ms 轮询一次用于展示进度。
pub fn discover_status_json() -> String {
    let state = lock_discovery();
    let found = state
        .hosts
        .iter()
        .map(|host| format!("{{\"host\":{},\"protocol\":\"smb\"}}", json(host)))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "{{\"ok\":true,\"running\":{},\"scanned\":{},\"total\":{},\"subnet\":{},\"local\":{},\"found\":[{}],\"error\":{}}}",
        state.running,
        state.scanned,
        state.total,
        json(&state.subnet),
        json(&state.local),
        found,
        json(&state.error)
    )
}

/// 把当前曲目路径转换成 DLNA 渲染器可访问的局域网 URL。
///
/// - 已经是本机流代理地址：替换为局域网 IP；
/// - 远程 HTTP 地址：原样返回；
/// - 本地文件：注册一个 Local 代理并以局域网 IP 暴露。
pub fn lan_url_for(path: &str) -> Result<String, String> {
    let Some(ip) = lan_ip() else {
        return Err("未连接到局域网".into());
    };
    let port = proxy_port();
    if port == 0 {
        return Err("本地流代理未启动".into());
    }
    if let Some(rest) = path.strip_prefix("http://127.0.0.1:") {
        if let Some((port_text, token)) = rest.split_once('/') {
            if port_text.parse::<u16>().ok() == Some(port) {
                return Ok(format!("http://{ip}:{port}/{token}"));
            }
        }
    }
    if path.starts_with("http://") || path.starts_with("https://") {
        return Ok(path.to_string());
    }
    let url = prepare_local_stream(PathBuf::from(path))?;
    Ok(url.replace("127.0.0.1", &ip))
}

pub fn proxy_port() -> u16 {
    runtime().map(|runtime| runtime.proxy_port).unwrap_or(0)
}

fn handle_proxy(mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut request = Vec::new();
    let mut buffer = [0u8; 2048];
    while !request.windows(4).any(|window| window == b"\r\n\r\n") && request.len() < 16 * 1024 {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => return,
            Ok(size) => request.extend_from_slice(&buffer[..size]),
        }
    }
    let text = String::from_utf8_lossy(&request);
    let mut lines = text.split("\r\n");
    let Some(first) = lines.next() else { return };
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let raw_path = parts.next().unwrap_or("/");
    let token = raw_path
        .trim_start_matches('/')
        .split('?')
        .next()
        .unwrap_or_default()
        .to_string();
    let mut range: Option<(u64, Option<u64>)> = None;
    for line in lines {
        let lower = line.to_lowercase();
        if let Some(rest) = lower.strip_prefix("range:") {
            if let Some((start, end)) = rest.trim().strip_prefix("bytes=").and_then(|value| {
                let (start, end) = value.split_once('-')?;
                Some((start.parse::<u64>().ok()?, end.trim().parse::<u64>().ok()))
            }) {
                range = Some((start, end));
            }
        }
    }
    let Some(runtime) = runtime() else {
        respond_error(&mut stream, 503, "service not ready");
        return;
    };
    let target = runtime
        .streams
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&token)
        .cloned();
    let Some(target) = target else {
        respond_error(&mut stream, 404, "stream not found");
        return;
    };
    match target {
        ProxyTarget::Local { path } => serve_local(&mut stream, &path, method, range),
        ProxyTarget::WebDav { server, path } => {
            serve_webdav(&mut stream, &server, &path, method, range)
        }
        ProxyTarget::Smb { server, path } => serve_smb(&mut stream, &server, &path, method, range),
    }
}

fn serve_local(
    stream: &mut TcpStream,
    path: &PathBuf,
    method: &str,
    range: Option<(u64, Option<u64>)>,
) {
    let Ok(meta) = std::fs::metadata(path) else {
        respond_error(stream, 404, "file not found");
        return;
    };
    let size = meta.len();
    let (start, end) = resolve_range(size, range);
    if start >= size {
        respond_error(stream, 416, "range not satisfiable");
        return;
    }
    let partial = range.is_some();
    send_headers(stream, if partial { 206 } else { 200 }, size, start, end, partial);
    if method.eq_ignore_ascii_case("HEAD") {
        return;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    use std::io::Seek;
    if file.seek(std::io::SeekFrom::Start(start)).is_err() {
        return;
    }
    copy_n(&mut file, stream, end - start + 1);
}

fn serve_webdav(
    stream: &mut TcpStream,
    server: &LanServer,
    path: &str,
    method: &str,
    range: Option<(u64, Option<u64>)>,
) {
    let url = webdav_url(server, path);
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(6))
        .timeout_read(Duration::from_secs(30))
        .build();
    let mut request = agent.get(&url);
    if let Some(auth) = auth_header(server) {
        request = request.set("Authorization", &auth);
    }
    if let Some((start, end)) = range {
        let header = match end {
            Some(end) => format!("bytes={start}-{end}"),
            None => format!("bytes={start}-"),
        };
        request = request.set("Range", &header);
    }
    let response = match request.call() {
        Ok(response) => response,
        Err(_) => {
            respond_error(stream, 502, "webdav request failed");
            return;
        }
    };
    let status = response.status();
    let total = response
        .header("Content-Length")
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    if status == 206 {
        let fallback_total = total;
        let (start, end, range_total) = response
            .header("Content-Range")
            .and_then(parse_content_range)
            .unwrap_or((0, fallback_total.saturating_sub(1), fallback_total));
        send_headers(stream, 206, range_total, start, end, true);
        if method.eq_ignore_ascii_case("HEAD") {
            return;
        }
        copy_n(response.into_reader(), stream, end.saturating_sub(start) + 1);
        return;
    }
    // 服务器忽略 Range：跳过前缀后转发。
    if total == 0 {
        // 分块传输没有 Content-Length：退回 HTTP/1.0 风格的 EOF 流式输出，
        // 否则会发出长度为 0 的响应导致播放器拿到空文件。
        let header = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(header.as_bytes());
        if method.eq_ignore_ascii_case("HEAD") {
            return;
        }
        copy_all(response.into_reader(), stream);
        return;
    }
    let (start, end) = resolve_range(total, range);
    send_headers(
        stream,
        if range.is_some() { 206 } else { 200 },
        total,
        start,
        end,
        range.is_some(),
    );
    if method.eq_ignore_ascii_case("HEAD") {
        return;
    }
    let mut reader = response.into_reader();
    if start > 0 {
        let mut skip = vec![0u8; 64 * 1024];
        let mut left = start;
        while left > 0 {
            let want = (left as usize).min(skip.len());
            match reader.read(&mut skip[..want]) {
                Ok(0) | Err(_) => return,
                Ok(size) => left -= size as u64,
            }
        }
    }
    copy_n(reader, stream, end.saturating_sub(start) + 1);
}

fn parse_content_range(value: &str) -> Option<(u64, u64, u64)> {
    // 形如 `bytes 0-1023/4096`
    let value = value.strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    Some((start.parse().ok()?, end.parse().ok()?, total.parse().ok()?))
}

/// 把 href / URL 统一成路径形式（去掉协议、主机与末尾斜杠），用于判断
/// PROPFIND 返回的第一条是否是请求目录自身。
fn normalize_url_path(value: &str) -> String {
    let mut text = value;
    if let Some(index) = text.find("://") {
        let rest = &text[index + 3..];
        text = rest.find('/').map(|slash| &rest[slash..]).unwrap_or("/");
    }
    let decoded = decode_path(text);
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

fn serve_smb(
    stream: &mut TcpStream,
    server: &LanServer,
    path: &str,
    method: &str,
    range: Option<(u64, Option<u64>)>,
) {
    let Some(runtime) = runtime() else {
        respond_error(stream, 503, "service not ready");
        return;
    };
    let (open_tx, open_rx) = mpsc::channel();
    if runtime
        .smb_tx
        .send(SmbCmd::Open {
            server: server.clone(),
            path: path.to_string(),
            reply: open_tx,
        })
        .is_err()
    {
        respond_error(stream, 503, "smb worker gone");
        return;
    }
    let Ok(Ok((handle, size))) = open_rx.recv_timeout(Duration::from_secs(20)) else {
        respond_error(stream, 502, "smb open failed");
        return;
    };
    let (start, end) = resolve_range(size, range);
    let partial = range.is_some();
    send_headers(
        stream,
        if partial { 206 } else { 200 },
        size,
        start,
        end,
        partial,
    );
    if method.eq_ignore_ascii_case("HEAD") {
        close_smb(runtime, handle);
        return;
    }
    let mut offset = start;
    while offset <= end {
        let want = (end - offset + 1).min(PROXY_READ_CHUNK as u64);
        let Ok(chunk) = smb_read(runtime, handle, offset, want) else {
            break;
        };
        if chunk.is_empty() {
            break;
        }
        if stream.write_all(&chunk).is_err() {
            break;
        }
        offset += chunk.len() as u64;
        if (chunk.len() as u64) < want {
            break;
        }
    }
    close_smb(runtime, handle);
}

fn smb_read(runtime: &LanRuntime, handle: u64, offset: u64, len: u64) -> Result<Vec<u8>, String> {
    let (tx, rx) = mpsc::channel();
    runtime
        .smb_tx
        .send(SmbCmd::Read {
            handle,
            offset,
            len,
            reply: tx,
        })
        .map_err(|_| "SMB 工作线程已退出".to_string())?;
    rx.recv_timeout(Duration::from_secs(20))
        .map_err(|_| "SMB 读取超时".to_string())?
}

fn close_smb(runtime: &LanRuntime, handle: u64) {
    let _ = runtime.smb_tx.send(SmbCmd::Close { handle });
}

fn resolve_range(total: u64, range: Option<(u64, Option<u64>)>) -> (u64, u64) {
    let last = total.saturating_sub(1);
    match range {
        Some((start, Some(end))) => (start.min(last), end.min(last)),
        Some((start, None)) => (start.min(last), last),
        None => (0, last),
    }
}

fn send_headers(
    stream: &mut TcpStream,
    status: u16,
    total: u64,
    start: u64,
    end: u64,
    partial: bool,
) {
    let reason = if status == 206 { "Partial Content" } else { "OK" };
    let length = end.saturating_sub(start) + 1;
    let mut header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nConnection: close\r\n"
    );
    if partial {
        header.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    }
    header.push_str("\r\n");
    let _ = stream.write_all(header.as_bytes());
}

fn copy_n(mut reader: impl Read, stream: &mut TcpStream, limit: u64) {
    let mut left = limit;
    let mut buffer = vec![0u8; 64 * 1024];
    while left > 0 {
        let want = (left as usize).min(buffer.len());
        match reader.read(&mut buffer[..want]) {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                if stream.write_all(&buffer[..size]).is_err() {
                    break;
                }
                left -= size as u64;
            }
        }
    }
}

fn copy_all(mut reader: impl Read, stream: &mut TcpStream) {
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(size) => {
                if stream.write_all(&buffer[..size]).is_err() {
                    break;
                }
            }
        }
    }
}

fn respond_error(stream: &mut TcpStream, status: u16, message: &str) {
    let body = message.as_bytes();
    let header = format!(
        "HTTP/1.1 {status} Error\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
}

/* ---------------- 工具 ---------------- */

fn json(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

fn encode_path(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn decode_path(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}
