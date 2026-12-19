//! System proxy resolution for BeRead's own HTTP clients.
//!
//! reqwest's built-in macOS system-proxy support (via hyper-util) reads only the
//! proxy host/port and ignores the Exceptions list and "Exclude simple
//! hostnames", so loopback, LAN and user-excluded hosts were routed through
//! Surge/Clash. We resolve the system settings ourselves and apply the full
//! exception rules; explicit `*_PROXY` / `NO_PROXY` env vars still win.

use std::net::IpAddr;

use ipnet::IpNet;
use reqwest::Url;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyRules {
    pub http: Option<String>,
    pub https: Option<String>,
    pub exceptions: Vec<String>,
    pub exclude_simple_hostnames: bool,
}

impl ProxyRules {
    /// Proxy URL to use for `url`, or `None` to connect directly.
    pub fn proxy_for(&self, url: &Url) -> Option<String> {
        let proxy = match url.scheme() {
            "https" => self.https.as_ref(),
            "http" => self.http.as_ref(),
            _ => None,
        }?;
        let host = url.host_str()?;
        if self.is_excepted(host) {
            return None;
        }
        Some(proxy.clone())
    }

    pub fn is_excepted(&self, host: &str) -> bool {
        let host = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
        let lower = host.to_ascii_lowercase();
        let ip = lower.parse::<IpAddr>().ok();
        if ip.is_none() && self.exclude_simple_hostnames && !lower.contains('.') {
            return true;
        }
        self.exceptions.iter().any(|raw| {
            let rule = raw.trim().to_ascii_lowercase();
            if rule.is_empty() {
                return false;
            }
            if rule == "*" {
                return true;
            }
            if rule == "<local>" {
                return ip.is_none() && !lower.contains('.');
            }
            if let Some(ip) = ip {
                if let Ok(net) = rule.parse::<IpNet>() {
                    return net.contains(&ip);
                }
                return rule.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() == Ok(ip);
            }
            // "*.example.com", ".example.com" and "example.com" all cover the
            // domain and its subdomains (macOS / curl semantics).
            let domain = rule.trim_start_matches("*.").trim_start_matches('.');
            !domain.is_empty() && (lower == domain || lower.ends_with(&format!(".{domain}")))
        })
    }
}

fn env_proxy_configured() -> bool {
    ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
        .iter()
        .any(|k| std::env::var(k).map_or(false, |v| !v.trim().is_empty()))
}

/// Applies proxy settings to a client builder. Env vars → reqwest's own env
/// handling (honours NO_PROXY). Otherwise the macOS system proxy with its full
/// exception rules. Never uses hyper-util's exception-blind system reader.
pub fn configure(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    if env_proxy_configured() {
        let mut b = builder.no_proxy();
        let first = |keys: &[&str]| keys.iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()));
        let candidates = [
            first(&["HTTPS_PROXY", "https_proxy"]).map(|v| reqwest::Proxy::https(v.as_str())),
            first(&["HTTP_PROXY", "http_proxy"]).map(|v| reqwest::Proxy::http(v.as_str())),
            first(&["ALL_PROXY", "all_proxy"]).map(|v| reqwest::Proxy::all(v.as_str())),
        ];
        for proxy in candidates.into_iter().flatten().flatten() {
            b = b.proxy(proxy.no_proxy(reqwest::NoProxy::from_env()));
        }
        return b;
    }
    let builder = builder.no_proxy();
    match system_rules() {
        Some(rules) if rules.http.is_some() || rules.https.is_some() => {
            builder.proxy(reqwest::Proxy::custom(move |url| rules.proxy_for(url)))
        }
        _ => builder,
    }
}

#[cfg(target_os = "macos")]
fn system_rules() -> Option<ProxyRules> {
    use system_configuration::core_foundation::array::CFArray;
    use system_configuration::core_foundation::base::{CFType, TCFType};
    use system_configuration::core_foundation::dictionary::CFDictionary;
    use system_configuration::core_foundation::number::CFNumber;
    use system_configuration::core_foundation::string::CFString;
    use system_configuration::dynamic_store::SCDynamicStoreBuilder;

    let store = SCDynamicStoreBuilder::new("BeRead").build()?;
    let map: CFDictionary<CFString, CFType> = store.get_proxies()?;
    let get = |key: &str| map.find(CFString::new(key)).map(|v| v.clone());
    let num = |key: &str| get(key).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64());
    let text = |key: &str| get(key).and_then(|v| v.downcast::<CFString>()).map(|s| s.to_string());
    let proxy = |enable: &str, host: &str, port: &str| -> Option<String> {
        if num(enable)? == 0 {
            return None;
        }
        let host = text(host).filter(|h| !h.trim().is_empty())?;
        Some(match num(port) {
            Some(p) => format!("http://{host}:{p}"),
            None => format!("http://{host}"),
        })
    };
    let exceptions = get("ExceptionsList")
        .and_then(|v| v.downcast::<CFArray>())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let ty = unsafe { CFType::wrap_under_get_rule(*item as _) };
                    ty.downcast::<CFString>().map(|s| s.to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ProxyRules {
        http: proxy("HTTPEnable", "HTTPProxy", "HTTPPort"),
        https: proxy("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
        exceptions,
        exclude_simple_hostnames: num("ExcludeSimpleHostnames").unwrap_or(0) != 0,
    })
}

#[cfg(not(target_os = "macos"))]
fn system_rules() -> Option<ProxyRules> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> ProxyRules {
        ProxyRules {
            http: Some("http://127.0.0.1:6152".into()),
            https: Some("http://127.0.0.1:6152".into()),
            exceptions: [
                "127.0.0.0/8", "10.0.0.0/8", "192.168.0.0/16", "::1/128", "localhost", "*.local",
                "nas.home.arpa", ".corp.example",
            ]
            .map(String::from)
            .to_vec(),
            exclude_simple_hostnames: true,
        }
    }

    fn via(r: &ProxyRules, u: &str) -> Option<String> {
        r.proxy_for(&Url::parse(u).unwrap())
    }

    #[test]
    fn exceptions_bypass_proxy() {
        let r = rules();
        for u in [
            "http://127.0.0.1:9000/b", "http://localhost:9000", "http://[::1]:9000", "http://192.168.1.20",
            "https://minio.local", "https://nas.home.arpa", "https://s3.corp.example", "https://corp.example",
            "http://nas",
        ] {
            assert_eq!(via(&r, u), None, "{u} should connect directly");
        }
    }

    #[test]
    fn non_excepted_hosts_use_proxy_including_private_ones_user_did_not_exclude() {
        let r = rules();
        for u in ["https://s3.amazonaws.com", "https://abc.r2.cloudflarestorage.com", "http://172.16.0.9", "https://notcorp.example"] {
            assert_eq!(via(&r, u).as_deref(), Some("http://127.0.0.1:6152"), "{u} should use the proxy");
        }
    }

    #[test]
    fn disabled_scheme_and_wildcard() {
        let mut r = rules();
        r.http = None;
        assert_eq!(via(&r, "http://s3.amazonaws.com"), None);
        r.exceptions = vec!["*".into()];
        assert_eq!(via(&r, "https://s3.amazonaws.com"), None);
    }
}
