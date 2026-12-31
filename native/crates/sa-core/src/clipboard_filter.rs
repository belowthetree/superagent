use serde::{Deserialize, Serialize};

pub const CF_EXCLUDE_CLIPBOARD_MONITOR: &str = "ExcludeClipboardContentFromMonitorProcessing";
pub const CF_CAN_INCLUDE_IN_HISTORY: &str = "CanIncludeInClipboardHistory";
pub const CF_CLIPBOARD_VIEWER_IGNORE: &str = "Clipboard Viewer Ignore";

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ClipboardFormatSnapshot {
    pub present_formats: Vec<String>,
    pub can_include_in_history: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardBlockReason {
    PasswordManagerExcludeMonitor,
    PasswordManagerHistoryDisabled,
    PasswordManagerViewerIgnore,
    SensitiveSecretPattern(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardFilterDecision {
    Allow,
    Block(ClipboardBlockReason),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardHistoryItem {
    pub id: String,
    pub text: String,
    pub preview: String,
    pub created_at_ms: i64,
    pub char_count: usize,
}

#[derive(Debug, Clone)]
pub struct ClipboardHistoryRing {
    max_items: usize,
    seq: u64,
    items: Vec<ClipboardHistoryItem>,
}

impl ClipboardHistoryRing {
    pub fn new(max_items: usize) -> Self {
        Self {
            max_items: max_items.max(1),
            seq: 1,
            items: Vec::new(),
        }
    }

    pub fn from_items(max_items: usize, mut items: Vec<ClipboardHistoryItem>) -> Self {
        let cap = max_items.max(1);
        items.sort_by_key(|a| std::cmp::Reverse(a.created_at_ms));
        items.truncate(cap);
        let next_seq = items.len() as u64 + 1;
        Self {
            max_items: cap,
            seq: next_seq,
            items,
        }
    }

    pub fn push_text(&mut self, text: &str, now_ms: i64) -> Option<ClipboardHistoryItem> {
        if text.is_empty() {
            return None;
        }
        if let Some(pos) = self.items.iter().position(|it| it.text == text) {
            let mut existing = self.items.remove(pos);
            existing.created_at_ms = now_ms;
            self.items.insert(0, existing.clone());
            return Some(existing);
        }
        let id = format!("clip-{now_ms}-{}", self.seq);
        self.seq = self.seq.saturating_add(1);
        let char_count = text.chars().count();
        let preview = make_preview(text, 160);
        let item = ClipboardHistoryItem {
            id,
            text: text.to_string(),
            preview,
            created_at_ms: now_ms,
            char_count,
        };
        self.items.insert(0, item.clone());
        if self.items.len() > self.max_items {
            self.items.truncate(self.max_items);
        }
        Some(item)
    }

    pub fn list(&self, limit: usize) -> Vec<ClipboardHistoryItem> {
        let take = if limit == 0 {
            self.items.len()
        } else {
            limit.min(self.items.len())
        };
        self.items[..take].to_vec()
    }

    pub fn all_items(&self) -> &[ClipboardHistoryItem] {
        &self.items
    }

    pub fn delete(&mut self, id: &str) -> bool {
        if let Some(pos) = self.items.iter().position(|it| it.id == id) {
            self.items.remove(pos);
            true
        } else {
            false
        }
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }
}

fn make_preview(text: &str, max_chars: usize) -> String {
    let single_line = text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let src = if single_line.is_empty() { text } else { &single_line };
    let mut chars = src.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

/// Evaluates password-manager exclusion formats first, then sensitive secret patterns.
pub fn evaluate_clipboard_exclusion(
    formats: &ClipboardFormatSnapshot,
    text: Option<&str>,
) -> ClipboardFilterDecision {
    for fmt in &formats.present_formats {
        if fmt.eq_ignore_ascii_case(CF_EXCLUDE_CLIPBOARD_MONITOR) {
            return ClipboardFilterDecision::Block(
                ClipboardBlockReason::PasswordManagerExcludeMonitor,
            );
        }
        if fmt.eq_ignore_ascii_case(CF_CLIPBOARD_VIEWER_IGNORE) {
            return ClipboardFilterDecision::Block(
                ClipboardBlockReason::PasswordManagerViewerIgnore,
            );
        }
    }
    if formats.can_include_in_history == Some(0) {
        return ClipboardFilterDecision::Block(
            ClipboardBlockReason::PasswordManagerHistoryDisabled,
        );
    }
    if let Some(content) = text {
        if let Some(pattern) = detect_sensitive_secret(content) {
            return ClipboardFilterDecision::Block(
                ClipboardBlockReason::SensitiveSecretPattern(pattern.to_string()),
            );
        }
    }
    ClipboardFilterDecision::Allow
}

/// Deterministic linear-time secret/token scanner (ReDoS-free).
pub fn detect_sensitive_secret(text: &str) -> Option<&'static str> {
    if text.is_empty() {
        return None;
    }

    // 1. Private key PEM block
    if let Some(begin_idx) = text.find("-----BEGIN ") {
        if text[begin_idx..].contains("PRIVATE KEY-----") {
            return Some("private_key_pem");
        }
    }

    // 2. GitHub tokens
    for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"] {
        if has_prefixed_token(text, prefix, 20, is_token_char) {
            return Some("github_token");
        }
    }

    // 3. OpenAI / Anthropic / Stripe secret keys
    for prefix in ["sk-proj-", "sk-ant-", "sk_live_", "rk_live_", "sk-"] {
        if has_prefixed_token(text, prefix, 20, is_token_char) {
            return Some("api_secret_key");
        }
    }

    // 4. AWS Access Key ID
    if has_aws_access_key(text) {
        return Some("aws_access_key");
    }

    // 5. Slack tokens
    for prefix in ["xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-"] {
        if has_prefixed_token(text, prefix, 10, is_token_char) {
            return Some("slack_token");
        }
    }

    // 6. Google API key
    if has_exact_prefixed_token(text, "AIza", 35, is_b64url_char) {
        return Some("google_api_key");
    }

    // 7. GitLab PAT
    if has_prefixed_token(text, "glpat-", 20, is_token_char) {
        return Some("gitlab_token");
    }

    // 8. JWT
    if has_jwt(text) {
        return Some("jwt");
    }

    // 9. Authorization header tokens
    if has_auth_header_token(text, "Bearer ", 24) || has_auth_header_token(text, "Basic ", 20) {
        return Some("auth_header");
    }

    // 10. Database URL with embedded credentials
    if has_db_url_with_password(text) {
        return Some("database_url_credentials");
    }

    // 11. Key-value secret assignment
    if has_kv_secret_assignment(text) {
        return Some("kv_secret_assignment");
    }

    None
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_b64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric() && bytes[idx - 1] != b'_'
}

fn has_prefixed_token(
    text: &str,
    prefix: &str,
    min_suffix: usize,
    pred: fn(u8) -> bool,
) -> bool {
    let bytes = text.as_bytes();
    let p_len = prefix.len();
    let mut from = 0;
    while let Some(rel) = text[from..].find(prefix) {
        let idx = from + rel;
        let suffix_start = idx + p_len;
        if is_boundary_before(bytes, idx) {
            let mut end = suffix_start;
            while end < bytes.len() && pred(bytes[end]) {
                end += 1;
            }
            if end - suffix_start >= min_suffix {
                return true;
            }
            from = end.max(suffix_start);
        } else {
            from = suffix_start;
        }
    }
    false
}

fn has_exact_prefixed_token(
    text: &str,
    prefix: &str,
    exact_suffix: usize,
    pred: fn(u8) -> bool,
) -> bool {
    let bytes = text.as_bytes();
    let p_len = prefix.len();
    let mut from = 0;
    while let Some(rel) = text[from..].find(prefix) {
        let idx = from + rel;
        let suffix_start = idx + p_len;
        if is_boundary_before(bytes, idx) && suffix_start + exact_suffix <= bytes.len() {
            let end = suffix_start + exact_suffix;
            let after_ok = end == bytes.len() || !pred(bytes[end]);
            if after_ok && bytes[suffix_start..end].iter().all(|&b| pred(b)) {
                return true;
            }
        }
        from = suffix_start;
    }
    false
}

fn has_aws_access_key(text: &str) -> bool {
    let bytes = text.as_bytes();
    for prefix in ["AKIA", "ASIA"] {
        let mut from = 0;
        while let Some(rel) = text[from..].find(prefix) {
            let idx = from + rel;
            let start = idx + 4;
            let end = start + 16;
            if is_boundary_before(bytes, idx) && end <= bytes.len() {
                let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
                if after_ok
                    && bytes[start..end]
                        .iter()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                {
                    return true;
                }
            }
            from = start;
        }
    }
    false
}

fn has_jwt(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(rel) = text[from..].find("eyJ") {
        let idx = from + rel;
        if is_boundary_before(bytes, idx) {
            let mut end = idx;
            while end < bytes.len() && (is_b64url_char(bytes[end]) || bytes[end] == b'.') {
                end += 1;
            }
            let parts: Vec<&[u8]> = bytes[idx..end].split(|&b| b == b'.').collect();
            if parts.len() == 3
                && parts[0].len() >= 10
                && parts[1].starts_with(b"eyJ")
                && parts[1].len() >= 10
                && parts[2].len() >= 10
            {
                return true;
            }
            from = end.max(idx + 3);
        } else {
            from = idx + 3;
        }
    }
    false
}

fn has_auth_header_token(text: &str, scheme: &str, min_len: usize) -> bool {
    let lower = text.to_ascii_lowercase();
    let scheme_lower = scheme.to_ascii_lowercase();
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(rel) = lower[from..].find(&scheme_lower) {
        let idx = from + rel;
        let tok_start = idx + scheme.len();
        if is_boundary_before(bytes, idx) {
            let mut end = tok_start;
            while end < bytes.len()
                && (is_b64url_char(bytes[end]) || bytes[end] == b'.' || bytes[end] == b'=' || bytes[end] == b'+' || bytes[end] == b'/')
            {
                end += 1;
            }
            if end - tok_start >= min_len {
                return true;
            }
            from = end.max(tok_start);
        } else {
            from = tok_start;
        }
    }
    false
}

fn has_db_url_with_password(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for scheme in [
        "postgres://",
        "postgresql://",
        "mysql://",
        "mongodb://",
        "mongodb+srv://",
        "redis://",
    ] {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(scheme) {
            let auth_start = from + rel + scheme.len();
            let rest = &lower[auth_start..];
            let authority_end = rest
                .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
                .unwrap_or(rest.len());
            let authority = &rest[..authority_end];
            if let Some(at_pos) = authority.rfind('@') {
                let creds = &authority[..at_pos];
                if let Some(colon_pos) = creds.find(':') {
                    let pass = &creds[colon_pos + 1..];
                    if !pass.is_empty() && !is_placeholder_value(pass) {
                        return true;
                    }
                }
            }
            from = auth_start;
        }
    }
    false
}

fn has_kv_secret_assignment(text: &str) -> bool {
    const KEYS: &[&str] = &[
        "password",
        "passwd",
        "api_key",
        "apikey",
        "secret_key",
        "access_token",
        "client_secret",
        "private_key",
    ];
    let lower = text.to_ascii_lowercase();
    let bytes = text.as_bytes();
    for key in KEYS {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(key) {
            let idx = from + rel;
            let mut after = idx + key.len();
            if is_boundary_before(bytes, idx) {
                while after < bytes.len() && (bytes[after] == b' ' || bytes[after] == b'\t') {
                    after += 1;
                }
                if after < bytes.len() && (bytes[after] == b'=' || bytes[after] == b':') {
                    after += 1;
                    while after < bytes.len() && (bytes[after] == b' ' || bytes[after] == b'\t') {
                        after += 1;
                    }
                    let quote = if after < bytes.len() && (bytes[after] == b'"' || bytes[after] == b'\'') {
                        let q = bytes[after];
                        after += 1;
                        Some(q)
                    } else {
                        None
                    };
                    let val_start = after;
                    while after < bytes.len() {
                        let b = bytes[after];
                        if let Some(q) = quote {
                            if b == q {
                                break;
                            }
                        } else if b.is_ascii_whitespace() || b == b',' || b == b';' || b == b'&' || b == b')' || b == b'}' {
                            break;
                        }
                        after += 1;
                    }
                    let val = text[val_start..after].trim();
                    if val.len() >= 8 && !is_placeholder_value(val) {
                        return true;
                    }
                }
            }
            from = idx + key.len();
        }
    }
    false
}

fn is_placeholder_value(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "changeme" | "placeholder" | "example" | "your_key" | "your-key" | "redacted" | "xxxxxxxx"
    ) || lower.starts_with('<')
        || lower.starts_with('$')
        || lower.starts_with("your_")
        || lower.starts_with("your-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_password_manager_exclusion_formats() {
        let f1 = ClipboardFormatSnapshot {
            present_formats: vec!["excludeclipboardcontentfrommonitorprocessing".into()],
            can_include_in_history: Some(1),
        };
        assert_eq!(
            evaluate_clipboard_exclusion(&f1, Some("hello")),
            ClipboardFilterDecision::Block(ClipboardBlockReason::PasswordManagerExcludeMonitor)
        );

        let f2 = ClipboardFormatSnapshot {
            present_formats: vec![CF_CAN_INCLUDE_IN_HISTORY.into()],
            can_include_in_history: Some(0),
        };
        assert_eq!(
            evaluate_clipboard_exclusion(&f2, Some("hello")),
            ClipboardFilterDecision::Block(ClipboardBlockReason::PasswordManagerHistoryDisabled)
        );

        let f3 = ClipboardFormatSnapshot {
            present_formats: vec!["clipboard viewer ignore".into()],
            can_include_in_history: None,
        };
        assert_eq!(
            evaluate_clipboard_exclusion(&f3, Some("hello")),
            ClipboardFilterDecision::Block(ClipboardBlockReason::PasswordManagerViewerIgnore)
        );

        let allowed = ClipboardFormatSnapshot {
            present_formats: vec![CF_CAN_INCLUDE_IN_HISTORY.into()],
            can_include_in_history: Some(1),
        };
        assert_eq!(
            evaluate_clipboard_exclusion(&allowed, Some("plain memo text")),
            ClipboardFilterDecision::Allow
        );
    }

    #[test]
    fn detects_sensitive_secret_patterns() {
        let samples = [
            ("private_key_pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----"),
            ("github_token", "token=ghp_1234567890abcdefghijklmnop"),
            ("api_secret_key", "sk-proj-abcdefghijklmnopqrstuvwxyz0123"),
            ("aws_access_key", "AKIAIOSFODNN7EXAMPLE"),
            ("slack_token", "xoxb-123456789012-abcdef"),
            ("google_api_key", "AIzaSyA1234567890abcdefGHIJKLMNopqrstuv"),
            ("gitlab_token", "glpat-1234567890abcdefghij"),
            ("jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
            ("auth_header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456"),
            ("database_url_credentials", "postgres://admin:S3cretPass!@db.internal:5432/prod"),
            ("kv_secret_assignment", "api_key=\"super_secret_value_123\""),
        ];
        for (expected, sample) in samples {
            assert_eq!(
                detect_sensitive_secret(sample),
                Some(expected),
                "sample failed: {sample}"
            );
        }
    }

    #[test]
    fn avoids_false_positives_on_benign_text() {
        let benign = [
            "Hello world, meeting at 3pm.",
            "Please reset your password from the account settings page.",
            "https://example.com/docs/getting-started",
            "postgres://localhost:5432/mydb",
            "api_key=<YOUR_API_KEY>",
            "let count = items.len();",
            "short sk-12345 token",
        ];
        for text in benign {
            assert_eq!(detect_sensitive_secret(text), None, "false positive: {text}");
        }
    }

    #[test]
    fn manages_ring_dedupe_eviction_delete_and_clear() {
        let mut ring = ClipboardHistoryRing::new(2);
        let a = ring.push_text("first", 100).unwrap();
        let b = ring.push_text("second", 200).unwrap();
        assert_eq!(ring.list(10).len(), 2);
        assert_eq!(ring.list(10)[0].id, b.id);
        // Re-pushing existing moves to front without growing
        let a2 = ring.push_text("first", 300).unwrap();
        assert_eq!(a2.id, a.id);
        assert_eq!(ring.list(10)[0].id, a.id);
        // Eviction
        let c = ring.push_text("third", 400).unwrap();
        let ids: Vec<String> = ring.list(10).into_iter().map(|i| i.id).collect();
        assert_eq!(ids, vec![c.id.clone(), a.id.clone()]);
        assert!(ring.delete(&a.id));
        assert!(!ring.delete("missing"));
        ring.clear();
        assert!(ring.list(10).is_empty());
    }
}
