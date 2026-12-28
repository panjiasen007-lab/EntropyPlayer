//! 极简 DLNA / UPnP 投送：SSDP 发现 MediaRenderer + AVTransport 推送。
//!
//! 只做「把当前曲目推给局域网渲染器播放」这一条主链路，
//! 不实现完整的 UPnP 控制点（暂停 / 进度同步等由渲染器自行处理）。

use std::net::{SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

use serde::Serialize;

const RENDERER_ST: &str = "urn:schemas-upnp-org:device:MediaRenderer:1";

#[derive(Clone, Debug, Serialize)]
pub struct Renderer {
    pub name: String,
    /// AVTransport 控制地址（绝对 URL）
    pub control_url: String,
    pub location: String,
}

fn msearch(st: &str) -> String {
    format!(
        "M-SEARCH * HTTP/1.1\r\n\
HOST: 239.255.255.250:1900\r\n\
MAN: \"ssdp:discover\"\r\n\
MX: 2\r\n\
ST: {st}\r\n\r\n"
    )
}

/// 一次扫描的目标：组播地址 + 网段广播 + 255.255.255.255。
/// 部分路由器 / AP 会过滤组播，广播往往还能到达，双管齐下提高发现率。
fn search_targets() -> Vec<SocketAddr> {
    let mut targets = vec![
        "239.255.255.250:1900".parse().unwrap(),
        "255.255.255.255:1900".parse().unwrap(),
    ];
    if let Some(local) = crate::lan::lan_ip() {
        let octets: Vec<u32> = local
            .split('.')
            .filter_map(|part| part.parse().ok())
            .collect();
        if octets.len() == 4 {
            let broadcast = format!("{}.{}.{}.255:1900", octets[0], octets[1], octets[2]);
            if let Ok(addr) = broadcast.parse() {
                targets.push(addr);
            }
        }
    }
    targets.dedup();
    targets
}

/// 发现局域网内的 DLNA 渲染器（电视 / 音箱 / 功放）。
pub fn discover(timeout_ms: u64) -> Vec<Renderer> {
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
        return Vec::new();
    };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = socket.set_multicast_ttl_v4(2);
    let targets = search_targets();
    let locations = exchange(&socket, &targets, timeout_ms);
    describe_all(locations)
}

/// 手动添加：对指定主机做单播 M-SEARCH，或直接把输入当作设备描述地址。
pub fn probe(target: &str) -> Vec<Renderer> {
    let target = target.trim();
    if target.is_empty() {
        return Vec::new();
    }
    if target.starts_with("http://") || target.starts_with("https://") {
        return describe(target).into_iter().collect();
    }
    let host = target.trim_end_matches('/');
    // 允许输入主机:端口
    let address = if host.rsplit_once(':').is_some() {
        host.to_string()
    } else {
        format!("{host}:1900")
    };
    let Ok(addr) = address.parse::<SocketAddr>() else {
        return Vec::new();
    };
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
        return Vec::new();
    };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));
    let locations = exchange(&socket, &[addr], 2500);
    describe_all(locations)
}

/// 发送 M-SEARCH 并在超时窗口内收集 LOCATION。
fn exchange(socket: &UdpSocket, targets: &[SocketAddr], timeout_ms: u64) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(800, 6000));
    let mut locations: Vec<String> = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut rounds = 0u32;
    let mut next_send = Instant::now();
    while Instant::now() < deadline {
        if rounds < 3 && Instant::now() >= next_send {
            for target in targets {
                for st in [RENDERER_ST, "ssdp:all"] {
                    let _ = socket.send_to(msearch(st).as_bytes(), target);
                }
            }
            rounds += 1;
            next_send = Instant::now() + Duration::from_millis(700);
        }
        match socket.recv_from(&mut buffer) {
            Ok((size, _)) => {
                let text = String::from_utf8_lossy(&buffer[..size]);
                if let Some(location) = header_value(&text, "location") {
                    if !locations.iter().any(|item| item.eq_ignore_ascii_case(&location)) {
                        locations.push(location);
                    }
                }
            }
            Err(_) => continue,
        }
    }
    locations
}

fn describe_all(locations: Vec<String>) -> Vec<Renderer> {
    let mut renderers = Vec::new();
    for location in locations {
        if let Some(renderer) = describe(&location) {
            if !renderers
                .iter()
                .any(|item: &Renderer| item.control_url == renderer.control_url)
            {
                renderers.push(renderer);
            }
        }
    }
    renderers
}

fn header_value(text: &str, name: &str) -> Option<String> {
    for line in text.lines() {
        if let Some((key, value)) = line.split_once(':') {
            if key.trim().eq_ignore_ascii_case(name) {
                return Some(value.trim().to_string());
            }
        }
    }
    None
}

/// 读取设备描述，拿到友好名称与 AVTransport 控制地址。
fn describe(location: &str) -> Option<Renderer> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(3))
        .timeout(Duration::from_secs(6))
        .build();
    let xml = agent.get(location).call().ok()?.into_string().ok()?;
    let name = tag_text(&xml, "friendlyName")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "DLNA 渲染器".into());
    // 找到 AVTransport 服务的 controlURL；不同设备命名空间前缀不同，按标签名扫描。
    let control = extract_avtransport_control(&xml)?;
    let control_url = resolve_url(location, &control);
    Some(Renderer {
        name,
        control_url,
        location: location.to_string(),
    })
}

fn extract_avtransport_control(xml: &str) -> Option<String> {
    // 在包含 AVTransport 的 <service> 块里取 <controlURL>。
    for block in tag_blocks(xml, "service") {
        if block.contains("AVTransport") {
            if let Some(url) = tag_text(&block, "controlURL") {
                if !url.trim().is_empty() {
                    return Some(url.trim().to_string());
                }
            }
        }
    }
    None
}

fn resolve_url(base: &str, path: &str) -> String {
    if path.starts_with("http://") || path.starts_with("https://") {
        return path.to_string();
    }
    let origin = if let Some(scheme_end) = base.find("://") {
        let rest = &base[scheme_end + 3..];
        let host_end = rest.find('/').map(|index| scheme_end + 3 + index).unwrap_or(base.len());
        &base[..host_end]
    } else {
        base
    };
    if path.starts_with('/') {
        return format!("{origin}{path}");
    }
    let dir = base.rsplit_once('/').map(|(head, _)| head).unwrap_or(base);
    format!("{dir}/{path}")
}

/// 推送到渲染器并开始播放。
pub fn cast(control_url: &str, media_url: &str, title: &str, mime: &str) -> Result<(), String> {
    let metadata = format!(
        "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" \
xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">\
<item id=\"1\" parentID=\"0\" restricted=\"1\"><dc:title>{}</dc:title>\
<upnp:class>object.item.audioItem.musicTrack</upnp:class>\
<res protocolInfo=\"http-get:*:{}:*\">{}</res></item></DIDL-Lite>",
        escape_xml(title),
        escape_xml(mime),
        escape_xml(media_url)
    );
    let set_uri = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" \
s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>\
<u:SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">\
<InstanceID>0</InstanceID><CurrentURI>{}</CurrentURI>\
<CurrentURIMetaData>{}</CurrentURIMetaData>\
</u:SetAVTransportURI></s:Body></s:Envelope>",
        escape_xml(media_url),
        escape_xml(&metadata)
    );
    soap(control_url, "SetAVTransportURI", &set_uri)?;
    let play = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" \
s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>\
<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">\
<InstanceID>0</InstanceID><Speed>1</Speed>\
</u:Play></s:Body></s:Envelope>";
    soap(control_url, "Play", play)
}

fn soap(control_url: &str, action: &str, body: &str) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(3))
        .timeout(Duration::from_secs(8))
        .build();
    let soap_action = format!("\"urn:schemas-upnp-org:service:AVTransport:1#{action}\"");
    agent
        .post(control_url)
        .set("Content-Type", "text/xml; charset=\"utf-8\"")
        .set("SOAPACTION", &soap_action)
        .send_string(body)
        .map_err(|error| match error {
            ureq::Error::Status(code, _) => format!("渲染器返回 {code}"),
            ureq::Error::Transport(transport) => format!("连接渲染器失败：{transport}"),
        })?;
    Ok(())
}

fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn tag_text(xml: &str, name: &str) -> Option<String> {
    tag_blocks(xml, name).into_iter().next()
}

fn tag_blocks(xml: &str, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(open) = xml[cursor..].find('<') {
        let start = cursor + open;
        let Some(close) = xml[start..].find('>') else { break };
        let tag_end = start + close;
        let raw = xml[start + 1..tag_end].trim();
        cursor = tag_end + 1;
        if raw.is_empty() || raw.starts_with('/') || raw.starts_with('!') || raw.starts_with('?') {
            continue;
        }
        let self_closing = raw.ends_with('/');
        let tag_name = raw
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or_default();
        let local = tag_name.rsplit(':').next().unwrap_or(tag_name);
        if !local.eq_ignore_ascii_case(name) {
            continue;
        }
        if self_closing {
            out.push(String::new());
            continue;
        }
        let close_tag = format!("</{tag_name}>");
        let rest = &xml[tag_end + 1..];
        let lower = rest.to_lowercase();
        let Some(close_rel) = lower.find(&close_tag.to_lowercase()) else {
            continue;
        };
        out.push(rest[..close_rel].trim().to_string());
        cursor = tag_end + 1 + close_rel + close_tag.len();
    }
    out
}
