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
use std::sync::atomic::{AtomicU64, Ordering};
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
                    SmbCmd::List { server, path, reply } => {
                        let result = runtime.block_on(async {
                            ensure_smb_client(&mut clients, &server).await?;
                            let entry = clients.get_mut(&server.id).unwrap();
                            let relative = smb_relative(&server, &path);
                            let entries = entry
                                .0
                                .list_directory(&mut entry.1, &relative)
                                .await
                                .map_err(|error| error.to_string())?;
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
    let user = if server.username.is_empty() {
        "guest"
    } else {
        server.username.as_str()
    };
    let mut client = tokio::time::timeout(
        Duration::from_secs(10),
        smb2::connect(&address, user, &server.password),
    )
    .await
    .map_err(|_| "连接 SMB 服务器超时".to_string())?
    .map_err(|error| format!("连接 SMB 服务器失败：{error}"))?;
    let tree = client
        .connect_share(&share)
        .await
        .map_err(|error| format!("打开共享 {share} 失败：{error}"))?;
    clients.insert(server.id.clone(), (client, tree, share));
    Ok(())
}

fn split_share(path: &str) -> (String, String) {
    let trimmed = path.trim_matches('/');
    let mut parts = trimmed.splitn(2, '/');
    let share = parts.next().unwrap_or_default().to_string();
    let root = parts.next().unwrap_or_default().to_string();
    (share, root)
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
        // 根目录：部分服务器对空字符串返回错误，用 "." 更稳妥。
        ".".to_string()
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
