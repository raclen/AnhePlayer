use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::time::Instant;

use reqwest::blocking::{ClientBuilder, Response};
use reqwest::header::{HeaderMap, HeaderValue, LOCATION, RANGE};
use reqwest::{redirect::Policy, StatusCode, Url};

const MAX_RADIO_REDIRECTS: usize = 4;

#[derive(Clone, Copy)]
pub(super) enum UpstreamRoute {
    Plugin,
    Public,
    Radio { next_hop_deadline: Instant },
}

#[derive(Debug)]
pub(super) enum UpstreamError {
    TargetDenied,
    InvalidRedirect,
    RedirectLimit,
    RedirectTimeout,
    Client,
    Request(reqwest::Error),
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (segments[0] & 0xfe00) == 0xfc00
        || (segments[0] & 0xffc0) == 0xfe80
        || (segments[0] & 0xffc0) == 0xfec0
        || ip
            .to_ipv4_mapped()
            .is_some_and(|mapped| !is_public_ipv4(mapped)))
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_ipv4(ip),
        IpAddr::V6(ip) => is_public_ipv6(ip),
    }
}

fn resolve_public_target(url: &Url) -> Result<Option<(&str, Vec<SocketAddr>)>, UpstreamError> {
    let denied = UpstreamError::TargetDenied;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(denied);
    }
    let host = url.host_str().ok_or(UpstreamError::TargetDenied)?;
    let normalized = host.trim_end_matches('.');
    if normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".localdomain")
    {
        return Err(denied);
    }
    if let Ok(ip) = normalized.trim_matches(['[', ']']).parse::<IpAddr>() {
        return is_public_ip(ip).then_some(None).ok_or(denied);
    }

    let port = url
        .port_or_known_default()
        .ok_or(UpstreamError::TargetDenied)?;
    let addresses: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|_| UpstreamError::TargetDenied)?
        .collect();
    if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
        return Err(denied);
    }
    // 使用请求 URI 的实际域名作为 DNS 绑定键，包括域名末尾的点。
    Ok(Some((host, addresses)))
}

fn redirect_target(base: &Url, location: Option<&HeaderValue>) -> Result<Url, UpstreamError> {
    let location = location
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(UpstreamError::InvalidRedirect)?;
    let mut next = base
        .join(location)
        .map_err(|_| UpstreamError::InvalidRedirect)?;
    if base.scheme() == "https" && next.scheme() == "http" {
        return Err(UpstreamError::TargetDenied);
    }
    next.set_fragment(None);
    Ok(next)
}

pub(super) fn request_upstream(
    mut url: Url,
    mut headers: HeaderMap,
    route: UpstreamRoute,
    make_client: impl Fn() -> ClientBuilder,
) -> Result<Response, UpstreamError> {
    url.set_fragment(None);
    let next_hop_deadline = match route {
        UpstreamRoute::Radio { next_hop_deadline } => Some(next_hop_deadline),
        _ => None,
    };
    for hop in 0..=MAX_RADIO_REDIRECTS {
        let hop_deadline = next_hop_deadline.filter(|_| hop > 0);
        if hop_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(UpstreamError::RedirectTimeout);
        }
        let mut builder = make_client();
        if matches!(route, UpstreamRoute::Plugin) {
            // 插件音源保留原有局域网和重定向行为。
            builder = builder.redirect(Policy::limited(10));
        } else {
            builder = builder.redirect(Policy::none());
            // 每一跳都重新解析并校验所有地址，直连时固定到已验证的 DNS 结果。
            if let Some((host, addresses)) = resolve_public_target(&url)? {
                builder = builder.resolve_to_addrs(host, &addresses);
            }
        }
        if let Some(deadline) = hop_deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(UpstreamError::RedirectTimeout);
            }
            // 只限制后续跳转建连；响应头和音频读取保留原有超时。
            builder = builder.connect_timeout(remaining);
        }
        let client = builder.build().map_err(|_| UpstreamError::Client)?;
        let response = client
            .get(url.clone())
            .headers(headers.clone())
            .send()
            .map_err(UpstreamError::Request)?;
        if next_hop_deadline.is_none()
            || !matches!(
                response.status(),
                StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
            )
        {
            return Ok(response);
        }
        if hop == MAX_RADIO_REDIRECTS {
            return Err(UpstreamError::RedirectLimit);
        }
        let next = redirect_target(&url, response.headers().get(LOCATION))?;
        if next == url {
            return Err(UpstreamError::RedirectLimit);
        }
        if next.origin() != url.origin() {
            // 跨源只保留播放必需的请求头，且跳回原站时也不恢复已清掉的凭据。
            let range = headers.remove(RANGE);
            let icy = headers.remove("icy-metadata");
            headers.clear();
            if let Some(value) = range {
                headers.insert(RANGE, value);
            }
            if let Some(value) = icy {
                headers.insert("icy-metadata", value);
            }
        }
        url = next;
    }
    unreachable!("the last hop always returns")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::Duration;

    // 所有测试请求只连接此本机夹具；URL 中的公网 IP 不会被实际访问。
    fn mock_http_proxy(
        count: usize,
        handle: impl Fn(usize, tiny_http::Request) + Send + 'static,
    ) -> (String, thread::JoinHandle<()>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let proxy = format!("http://{}", server.server_addr().to_ip().unwrap());
        let worker = thread::spawn(move || {
            for index in 0..count {
                let request = server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap();
                handle(index, request);
            }
            assert!(server
                .recv_timeout(Duration::from_millis(100))
                .unwrap()
                .is_none());
        });
        (proxy, worker)
    }

    fn client_through(proxy: &str) -> ClientBuilder {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .proxy(reqwest::Proxy::http(proxy).unwrap())
            .timeout(Duration::from_secs(5))
    }

    fn radio_route() -> UpstreamRoute {
        UpstreamRoute::Radio {
            next_hop_deadline: Instant::now() + Duration::from_secs(5),
        }
    }

    fn reply_redirect(request: tiny_http::Request, status: u16, location: &str) {
        request
            .respond(
                tiny_http::Response::empty(status)
                    .with_header(tiny_http::Header::from_bytes("Location", location).unwrap()),
            )
            .unwrap();
    }

    #[test]
    fn radio_follows_relative_and_cross_origin_redirects_with_stream_headers() {
        let (proxy, server) = mock_http_proxy(3, |hop, request| {
            let header = |key: &'static str| {
                request
                    .headers()
                    .iter()
                    .find(|entry| entry.field.equiv(key))
                    .map(|entry| entry.value.as_str())
            };
            assert_eq!(header("Range"), Some("bytes=0-"));
            assert_eq!(header("Icy-MetaData"), Some("1"));
            assert_eq!(header("Authorization").is_some(), hop < 2);
            assert_eq!(header("Cookie").is_some(), hop < 2);
            assert_eq!(header("X-Custom-Token").is_some(), hop < 2);
            match hop {
                0 => {
                    assert_eq!(request.url(), "http://1.1.1.1/live/entry.aac");
                    reply_redirect(request, 302, "../edge/relay.aac?format=aac#ignored");
                }
                1 => {
                    assert_eq!(request.url(), "http://1.1.1.1/edge/relay.aac?format=aac");
                    reply_redirect(request, 307, "//9.9.9.9/live/stream.aac");
                }
                _ => {
                    assert_eq!(request.url(), "http://9.9.9.9/live/stream.aac");
                    request
                        .respond(
                            tiny_http::Response::from_data(b"audio-bytes".to_vec()).with_header(
                                tiny_http::Header::from_bytes("Content-Type", "audio/aacp")
                                    .unwrap(),
                            ),
                        )
                        .unwrap();
                }
            }
        });
        let mut headers = HeaderMap::new();
        headers.insert(RANGE, HeaderValue::from_static("bytes=0-"));
        headers.insert("icy-metadata", HeaderValue::from_static("1"));
        headers.insert("authorization", HeaderValue::from_static("Bearer fixture"));
        headers.insert("cookie", HeaderValue::from_static("session=fixture"));
        headers.insert("x-custom-token", HeaderValue::from_static("fixture"));
        let response = request_upstream(
            Url::parse("http://1.1.1.1/live/entry.aac").unwrap(),
            headers,
            radio_route(),
            || client_through(&proxy),
        )
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "audio/aacp");
        assert_eq!(response.bytes().unwrap().as_ref(), b"audio-bytes");
        server.join().unwrap();
    }

    #[test]
    fn radio_rejects_disallowed_targets_before_the_next_request() {
        for location in [
            "http://127.0.0.1/live",
            "http://[::1]/live",
            "http://[::ffff:127.0.0.1]/live",
            "http://radio.localhost./live",
            "http://listener@9.9.9.9/live",
            "file:///fixture",
        ] {
            let (proxy, server) = mock_http_proxy(1, move |_, request| {
                reply_redirect(request, 302, location);
            });
            let result = request_upstream(
                Url::parse("http://1.1.1.1/live").unwrap(),
                HeaderMap::new(),
                radio_route(),
                || client_through(&proxy),
            );
            assert!(
                matches!(result, Err(UpstreamError::TargetDenied)),
                "{location}: {result:?}"
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn radio_bounds_redirects_and_refuses_invalid_locations() {
        let (proxy, server) = mock_http_proxy(MAX_RADIO_REDIRECTS + 1, |hop, request| {
            reply_redirect(request, 301, &format!("/hop/{}", hop + 1));
        });
        let url = Url::parse("http://1.1.1.1/hop/0").unwrap();
        let result = request_upstream(url.clone(), HeaderMap::new(), radio_route(), || {
            client_through(&proxy)
        });
        assert!(matches!(result, Err(UpstreamError::RedirectLimit)));
        server.join().unwrap();

        let (proxy, server) = mock_http_proxy(1, |_, request| {
            request.respond(tiny_http::Response::empty(302)).unwrap();
        });
        let result = request_upstream(url, HeaderMap::new(), radio_route(), || {
            client_through(&proxy)
        });
        assert!(matches!(result, Err(UpstreamError::InvalidRedirect)));
        server.join().unwrap();

        let https = Url::parse("https://1.1.1.1/live").unwrap();
        let http = HeaderValue::from_static("http://1.1.1.1/cleartext");
        assert!(matches!(
            redirect_target(&https, Some(&http)),
            Err(UpstreamError::TargetDenied)
        ));
    }

    #[test]
    fn radio_does_not_start_another_hop_after_the_deadline() {
        let (proxy, server) = mock_http_proxy(1, |_, request| {
            reply_redirect(request, 302, "/next");
        });
        let result = request_upstream(
            Url::parse("http://1.1.1.1/live").unwrap(),
            HeaderMap::new(),
            UpstreamRoute::Radio {
                next_hop_deadline: Instant::now(),
            },
            || client_through(&proxy),
        );
        assert!(matches!(result, Err(UpstreamError::RedirectTimeout)));
        server.join().unwrap();
    }

    #[test]
    fn radio_keeps_response_statuses_and_other_routes_keep_their_redirect_policy() {
        let url = Url::parse("http://1.1.1.1/live").unwrap();
        let (proxy, server) = mock_http_proxy(1, |_, request| {
            request.respond(tiny_http::Response::empty(304)).unwrap();
        });
        let result = request_upstream(url.clone(), HeaderMap::new(), radio_route(), || {
            client_through(&proxy)
        });
        assert_eq!(result.unwrap().status(), StatusCode::NOT_MODIFIED);
        server.join().unwrap();

        for (route, count, status) in [
            (UpstreamRoute::Public, 1, StatusCode::FOUND),
            (UpstreamRoute::Plugin, 2, StatusCode::OK),
        ] {
            let (proxy, server) = mock_http_proxy(count, |hop, request| {
                if hop == 0 {
                    reply_redirect(request, 302, "/next");
                } else {
                    request.respond(tiny_http::Response::empty(200)).unwrap();
                }
            });
            let result = request_upstream(url.clone(), HeaderMap::new(), route, || {
                client_through(&proxy)
            });
            assert_eq!(result.unwrap().status(), status);
            server.join().unwrap();
        }
    }
}
