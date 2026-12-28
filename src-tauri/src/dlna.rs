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

/// 该网段内除本机外的全部 1900 端口（单播 M-SEARCH 兜底）。
/// 组播被路由器 / 手机省电策略过滤时，逐个单播仍然可以发现设备。
fn unicast_hosts(prefix: (u8, u8, u8), own: Option<(u8, u8, u8, u8)>) -> Vec<SocketAddr> {
    let (a, b, c) = prefix;
    (1..=254u8)
        .filter(|host| own != Some((a, b, c, *host)))
        .filter_map(|host| format!("{a}.{b}.{c}.{host}:1900").parse().ok())
        .collect()
}

/// 发现局域网内的 DLNA 渲染器（电视 / 音箱 / 功放）。
///
/// 从路由表拿到全部直连网段后，每个网段都发组播 / 广播 / 单播扫段：
/// 手机默认路由是蜂窝（或 VPN）时，组播可能走错网卡，单播扫段仍能命中 Wi-Fi 设备。
pub fn discover(timeout_ms: u64) -> Vec<Renderer> {
    let prefixes = crate::lan::local_prefixes();
    let own = crate::lan::lan_ip().and_then(|ip| {
        let octets: Vec<u8> = ip.split('.').filter_map(|part| part.parse().ok()).collect();
        if octets.len() == 4 {
            Some((octets[0], octets[1], octets[2], octets[3]))
        } else {
            None
        }
    });
    let bind = own
        .map(|(a, b, c, d)| format!("{a}.{b}.{c}.{d}:0"))
        .unwrap_or_else(|| "0.0.0.0:0".to_string());
    let Ok(socket) = UdpSocket::bind(&bind) else {
        return Vec::new();
    };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = socket.set_multicast_ttl_v4(2);
    let mut targets = vec![
        "239.255.255.250:1900".parse().unwrap(),
        "255.255.255.255:1900".parse().unwrap(),
    ];
    let mut hosts: Vec<SocketAddr> = Vec::new();
    for prefix in &prefixes {
        targets.push(
            format!("{}.{}.{}.255:1900", prefix.0, prefix.1, prefix.2)
                .parse()
                .unwrap(),
        );
        hosts.extend(unicast_hosts(*prefix, own));
    }
    targets.dedup();
    let locations = exchange(&socket, &targets, &hosts, timeout_ms);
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
    let own = crate::lan::lan_ip().and_then(|ip| {
        let octets: Vec<u8> = ip.split('.').filter_map(|part| part.parse().ok()).collect();
        if octets.len() == 4 {
            Some((octets[0], octets[1], octets[2], octets[3]))
        } else {
            None
        }
    });
    let bind = own
        .map(|(a, b, c, d)| format!("{a}.{b}.{c}.{d}:0"))
        .unwrap_or_else(|| "0.0.0.0:0".to_string());
    let Ok(socket) = UdpSocket::bind(&bind) else {
        return Vec::new();
    };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));
    let locations = exchange(&socket, &[addr], &[], 2500);
    describe_all(locations)
}

/// 发送 M-SEARCH 并在超时窗口内收集 LOCATION。
fn exchange(
    socket: &UdpSocket,
    targets: &[SocketAddr],
    hosts: &[SocketAddr],
    timeout_ms: u64,
) -> Vec<String> {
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
            // 第二、三轮补上单播扫段（每轮只发一半，避免一次灌满缓冲）。
            if rounds > 0 && !hosts.is_empty() {
                let chunk = (hosts.len() + 1) / 2;
                let start = if rounds == 1 { 0 } else { chunk };
                let end = if rounds == 1 { chunk } else { hosts.len() };
                for host in &hosts[start.min(hosts.len())..end.min(hosts.len())] {
                    let _ = socket.send_to(msearch("ssdp:all").as_bytes(), host);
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
