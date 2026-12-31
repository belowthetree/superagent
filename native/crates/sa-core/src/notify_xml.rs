use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Difference between Windows FILETIME epoch (1601-01-01) and Unix epoch (1970-01-01) in 100ns ticks.
pub const WINDOWS_EPOCH_DIFF_100NS: i64 = 116_444_736_000_000_000;

/// Converts a Windows FILETIME (100ns ticks since 1601-01-01 UTC) to Unix epoch milliseconds.
/// Returns `0` for non-positive or pre-Unix-epoch timestamps.
pub fn filetime_100ns_to_unix_ms(ft: i64) -> i64 {
    if ft <= 0 || ft < WINDOWS_EPOCH_DIFF_100NS {
        return 0;
    }
    (ft - WINDOWS_EPOCH_DIFF_100NS) / 10_000
}

/// Decodes a `wpndatabase.db` Notification.Payload blob (UTF-8 or UTF-16LE, with or without BOM).
/// Returns `None` for empty payloads; never panics on invalid byte sequences.
pub fn decode_toast_payload_bytes(raw: &[u8]) -> Option<String> {
    if raw.is_empty() {
        return None;
    }
    if raw.len() >= 2 && raw[0] == 0xFF && raw[1] == 0xFE {
        let mut units = Vec::with_capacity((raw.len() - 2) / 2);
        let mut i = 2;
        while i + 1 < raw.len() {
            units.push(u16::from_le_bytes([raw[i], raw[i + 1]]));
            i += 2;
        }
        return Some(decode_utf16_lossy_trim_nul(&units));
    }
    if raw.len() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
        return Some(String::from_utf8_lossy(&raw[3..]).trim_end_matches('\0').to_string());
    }
    // Heuristic: UTF-16LE ASCII XML typically has NUL on odd indices.
    let sample_pairs = (raw.len() / 2).min(32);
    if sample_pairs >= 4 {
        let odd_nuls = (0..sample_pairs).filter(|&i| raw[i * 2 + 1] == 0).count();
        if odd_nuls * 4 >= sample_pairs * 3 {
            let mut units = Vec::with_capacity(raw.len() / 2);
            let mut i = 0;
            while i + 1 < raw.len() {
                units.push(u16::from_le_bytes([raw[i], raw[i + 1]]));
                i += 2;
            }
            return Some(decode_utf16_lossy_trim_nul(&units));
        }
    }
    Some(String::from_utf8_lossy(raw).trim_end_matches('\0').to_string())
}

fn decode_utf16_lossy_trim_nul(units: &[u16]) -> String {
    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end])
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastActionItem {
    pub content: String,
    pub arguments: String,
    pub activation_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedToastContent {
    pub title: String,
    pub message: String,
    pub launch_args: String,
    pub activation_type: String,
    pub scenario: String,
    pub actions: Vec<ToastActionItem>,
    pub has_interactive_actions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsToastRecord {
    pub toast_id: String,
    pub external_app_id: String,
    pub app_name: String,
    pub title: String,
    pub message: String,
    pub launch_args: String,
    pub activation_type: String,
    pub has_interactive_actions: bool,
    pub arrival_time_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expiry_time_ms: Option<i64>,
    pub expires_on_reboot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boot_id: Option<i64>,
}

/// Decodes common XML named entities and numeric character references safely.
pub fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rel_semi) = input[i + 1..].find(';') {
                let entity = &input[i + 1..i + 1 + rel_semi];
                let decoded = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => {
                        entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i += rel_semi + 2;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Substitutes `{key}` template placeholders using `vars`, leaving unknown keys intact.
pub fn substitute_template_vars(text: &str, vars: &HashMap<String, String>) -> String {
    if vars.is_empty() || !text.contains('{') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find('}') {
            let key = &after_open[..close];
            if !key.is_empty() && !key.contains('{') {
                if let Some(val) = vars.get(key) {
                    out.push_str(val);
                    rest = &after_open[close + 1..];
                    continue;
                }
            }
            out.push('{');
            out.push_str(&after_open[..=close]);
            rest = &after_open[close + 1..];
        } else {
            out.push('{');
            out.push_str(after_open);
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn find_tag_start(xml: &str, tag_name: &str, from: usize) -> Option<(usize, usize)> {
    let mut pos = from;
    let needle = format!("<{tag_name}");
    while let Some(rel) = xml[pos..].find(&needle) {
        let start = pos + rel;
        let after = start + needle.len();
        if after < xml.len() {
            let next = xml.as_bytes()[after];
            if next == b'>' || next == b'/' || next.is_ascii_whitespace() {
                if let Some(gt_rel) = find_tag_end(&xml[after..]) {
                    return Some((start, after + gt_rel + 1));
                }
                return None;
            }
        }
        pos = after;
    }
    None
}

fn find_tag_end(slice: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (idx, b) in slice.bytes().enumerate() {
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(idx),
            None => {}
        }
    }
    None
}

fn extract_attr(tag_slice: &str, attr_name: &str) -> Option<String> {
    let bytes = tag_slice.as_bytes();
    let mut i = 0;
    // Skip tag name
    while i < bytes.len() && bytes[i] != b' ' && bytes[i] != b'\t' && bytes[i] != b'\r' && bytes[i] != b'\n' && bytes[i] != b'>' && bytes[i] != b'/' {
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'>' {
            break;
        }
        let name_start = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' && bytes[i] != b'/' {
            i += 1;
        }
        let name = &tag_slice[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let raw_val = &tag_slice[val_start..i.min(bytes.len())];
            if i < bytes.len() {
                i += 1;
            }
            if name.eq_ignore_ascii_case(attr_name) {
                return Some(decode_xml_entities(raw_val));
            }
        } else {
            let val_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' && bytes[i] != b'/' {
                i += 1;
            }
            if name.eq_ignore_ascii_case(attr_name) {
                return Some(decode_xml_entities(&tag_slice[val_start..i]));
            }
        }
    }
    None
}

fn strip_cdata_or_decode(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed.strip_prefix("<![CDATA[").and_then(|s| s.strip_suffix("]]>")) {
        return inner.to_string();
    }
    decode_xml_entities(trimmed)
}

fn extract_tag_section<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let (_, content_start) = find_tag_start(xml, tag, 0)?;
    let close_needle = format!("</{tag}");
    let close_pos = xml[content_start..].find(&close_needle)?;
    Some(&xml[content_start..content_start + close_pos])
}

/// Parses a Windows Toast XML payload, applying optional `NotificationData` template variables.
/// Guaranteed never to panic on arbitrary or truncated XML strings.
pub fn parse_toast_xml(xml: &str, vars: &HashMap<String, String>) -> ParsedToastContent {
    let mut out = ParsedToastContent::default();
    if xml.trim().is_empty() {
        return out;
    }

    if let Some((start, end)) = find_tag_start(xml, "toast", 0) {
        let tag = &xml[start..end];
        if let Some(launch) = extract_attr(tag, "launch") {
            out.launch_args = substitute_template_vars(&launch, vars);
        }
        if let Some(act_type) = extract_attr(tag, "activationType") {
            out.activation_type = act_type;
        }
        if let Some(scenario) = extract_attr(tag, "scenario") {
            out.scenario = scenario;
        }
    }

    let text_scope = extract_tag_section(xml, "visual").unwrap_or(xml);
    let mut texts = Vec::new();
    let mut pos = 0;
    while let Some((start, end)) = find_tag_start(text_scope, "text", pos) {
        let open_tag = &text_scope[start..end];
        if open_tag.trim_end().ends_with("/>") {
            pos = end;
            continue;
        }
        if let Some(close_rel) = text_scope[end..].find("</text") {
            let inner = &text_scope[end..end + close_rel];
            let decoded = strip_cdata_or_decode(inner);
            let substituted = substitute_template_vars(&decoded, vars);
            let cleaned = substituted.trim().to_string();
            if !cleaned.is_empty() {
                texts.push(cleaned);
            }
            if let Some(gt_rel) = text_scope[end + close_rel..].find('>') {
                pos = end + close_rel + gt_rel + 1;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    if let Some(first) = texts.first() {
        out.title = first.clone();
        if texts.len() > 1 {
            out.message = texts[1..].join("\n");
        }
    }

    let has_input = find_tag_start(xml, "input", 0).is_some();
    let mut action_pos = 0;
    while let Some((start, end)) = find_tag_start(xml, "action", action_pos) {
        let tag = &xml[start..end];
        let content = extract_attr(tag, "content")
            .map(|s| substitute_template_vars(&s, vars))
            .unwrap_or_default();
        let arguments = extract_attr(tag, "arguments")
            .map(|s| substitute_template_vars(&s, vars))
            .unwrap_or_default();
        let activation_type = extract_attr(tag, "activationType")
            .unwrap_or_else(|| "foreground".to_string());
        out.actions.push(ToastActionItem {
            content,
            arguments,
            activation_type,
        });
        action_pos = end;
    }

    out.has_interactive_actions =
        has_input || out.actions.iter().any(|a| !a.activation_type.eq_ignore_ascii_case("system"));
    out
}

/// Filters out expired and reboot-invalidated toasts, deduplicates by `(toast_id, arrival_time_ms)`,
/// and sorts descending by `arrival_time_ms`.
pub fn filter_active_toasts(
    records: Vec<WindowsToastRecord>,
    now_unix_ms: i64,
    current_boot_id: Option<i64>,
) -> Vec<WindowsToastRecord> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(records.len());
    for rec in records {
        if rec
            .expiry_time_ms
            .is_some_and(|exp| exp > 0 && exp <= now_unix_ms)
        {
            continue;
        }
        if rec.expires_on_reboot {
            if let (Some(cur), Some(bid)) = (current_boot_id, rec.boot_id) {
                if cur != bid {
                    continue;
                }
            }
        }
        if seen.insert((rec.toast_id.clone(), rec.arrival_time_ms)) {
            out.push(rec);
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.arrival_time_ms));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_filetime_safely() {
        assert_eq!(filetime_100ns_to_unix_ms(0), 0);
        assert_eq!(filetime_100ns_to_unix_ms(-42), 0);
        assert_eq!(filetime_100ns_to_unix_ms(WINDOWS_EPOCH_DIFF_100NS - 1), 0);
        assert_eq!(filetime_100ns_to_unix_ms(WINDOWS_EPOCH_DIFF_100NS), 0);
        // 2024-01-01T00:00:00Z = 1704067200000 ms
        let ft = WINDOWS_EPOCH_DIFF_100NS + 1_704_067_200_000 * 10_000;
        assert_eq!(filetime_100ns_to_unix_ms(ft), 1_704_067_200_000);
    }

    #[test]
    fn decodes_utf8_and_utf16_payloads() {
        assert_eq!(decode_toast_payload_bytes(&[]), None);
        assert_eq!(
            decode_toast_payload_bytes(b"\xEF\xBB\xBF<toast/>").as_deref(),
            Some("<toast/>")
        );
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in "<toast><text>Hi</text></toast>".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_toast_payload_bytes(&utf16).as_deref(),
            Some("<toast><text>Hi</text></toast>")
        );
        let mut utf16_no_bom = Vec::new();
        for unit in "<toast/>".encode_utf16() {
            utf16_no_bom.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_toast_payload_bytes(&utf16_no_bom).as_deref(),
            Some("<toast/>")
        );
    }

    #[test]
    fn parses_toast_xml_entities_templates_and_actions() {
        let xml = r#"
            <toast launch="app=mail&amp;id={id}" activationType="foreground" scenario="reminder">
              <visual>
                <binding template="ToastGeneric">
                  <text>{sender} &lt;VIP&gt;</text>
                  <text>Build #{num} &quot;{status}&quot; &apos;done&apos;</text>
                  <text>Extra line {unknown}</text>
                </binding>
              </visual>
              <actions>
                <input id="reply" type="text" placeHolderContent="Reply"/>
                <action content="Open {target}" arguments="open={id}" activationType="foreground"/>
                <action content="Dismiss" arguments="dismiss" activationType="system"/>
              </actions>
            </toast>
        "#;
        let mut vars = HashMap::new();
        vars.insert("sender".into(), "Alice".into());
        vars.insert("num".into(), "42".into());
        vars.insert("status".into(), "ok".into());
        vars.insert("id".into(), "abc".into());
        vars.insert("target".into(), "PR".into());

        let parsed = parse_toast_xml(xml, &vars);
        assert_eq!(parsed.title, "Alice <VIP>");
        assert_eq!(parsed.message, "Build #42 \"ok\" 'done'\nExtra line {unknown}");
        assert_eq!(parsed.launch_args, "app=mail&id=abc");
        assert_eq!(parsed.activation_type, "foreground");
        assert_eq!(parsed.scenario, "reminder");
        assert_eq!(parsed.actions.len(), 2);
        assert_eq!(parsed.actions[0].content, "Open PR");
        assert_eq!(parsed.actions[0].arguments, "open=abc");
        assert!(parsed.has_interactive_actions);
    }

    #[test]
    fn distinguishes_system_only_vs_interactive_and_handles_malformed_xml() {
        let passive_xml = r#"<toast><visual><binding><text>Info</text></binding></visual><actions><action content="Close" activationType="system"/></actions></toast>"#;
        let passive = parse_toast_xml(passive_xml, &HashMap::new());
        assert_eq!(passive.title, "Info");
        assert_eq!(passive.message, "");
        assert!(!passive.has_interactive_actions);

        for bad in ["", "   ", "<toast launch=\"unterminated", "<text>oops", "<<<>>>&unknown;&#999999999;"] {
            let _ = parse_toast_xml(bad, &HashMap::new());
        }
        assert_eq!(decode_xml_entities("&#65;&#x42;&amp;"), "AB&");
        assert_eq!(substitute_template_vars("hello {unclosed", &HashMap::from([("a".into(), "b".into())])), "hello {unclosed");
    }

    #[test]
    fn filters_expired_and_reboot_invalidated_toasts() {
        let base = |id: &str, arrival: i64, expiry: Option<i64>, eor: bool, boot: Option<i64>| WindowsToastRecord {
            toast_id: id.into(),
            external_app_id: "App.Id".into(),
            app_name: "App".into(),
            title: id.into(),
            message: String::new(),
            launch_args: String::new(),
            activation_type: String::new(),
            has_interactive_actions: false,
            arrival_time_ms: arrival,
            expiry_time_ms: expiry,
            expires_on_reboot: eor,
            boot_id: boot,
        };
        let records = vec![
            base("keep-old", 1000, Some(5000), true, Some(7)),
            base("expired", 2000, Some(2999), false, Some(7)),
            base("reboot-stale", 2500, Some(9000), true, Some(6)),
            base("keep-new", 3000, None, false, Some(6)),
            base("keep-new", 3000, None, false, Some(6)), // duplicate
        ];
        let filtered = filter_active_toasts(records, 3000, Some(7));
        let ids: Vec<&str> = filtered.iter().map(|r| r.toast_id.as_str()).collect();
        assert_eq!(ids, vec!["keep-new", "keep-old"]);
    }
}
