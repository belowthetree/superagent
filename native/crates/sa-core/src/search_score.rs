#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchQueryError {
    Empty,
    WildcardOrSeparator,
}

const BLACKLISTED_SEGMENTS: &[&str] = &[
    "\\appdata\\",
    "\\start menu\\",
    "\\node_modules\\",
    "\\.git\\",
    "\\__pycache__\\",
    "\\$recycle.bin\\",
    "\\.trajectories\\",
];

/// Validate and normalize user text before passing to Everything IPC `QUERY2W`.
/// Rejects wildcards (`*`, `?`) and path separators (`/`, `\`) to keep search safe and predictable.
pub fn prepare_everything_query(raw: &str) -> Result<String, SearchQueryError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SearchQueryError::Empty);
    }
    if trimmed
        .chars()
        .any(|c| matches!(c, '*' | '?' | '\\' | '/' | '\0'))
    {
        return Err(SearchQueryError::WildcardOrSeparator);
    }
    let cleaned: String = trimmed
        .chars()
        .filter(|c| !matches!(c, '"' | '<' | '>' | '|' | '!' | ':'))
        .collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty() {
        return Err(SearchQueryError::Empty);
    }
    if cleaned.contains(' ') {
        Ok(format!("\"{cleaned}\""))
    } else {
        Ok(cleaned)
    }
}

/// Sanitize user input for Windows Search AQS `System.FileName:~"..."` filters.
/// Strips quotes, path separators, wildcards, operators, and control characters.
pub fn sanitize_aqs_filename_term(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '"' | '\\' | '/' | ':' | '*' | '?' | '<' | '>' | '|' | '(' | ')' | '~' | '!'
                )
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        None
    } else {
        Some(collapsed)
    }
}

/// Strict UTF-16 decoder that rejects unpaired surrogates instead of emitting U+FFFD garbage.
pub fn decode_utf16_strict(units: &[u16]) -> Option<String> {
    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
    String::from_utf16(&units[..end]).ok()
}

pub fn is_blacklisted_search_path(path: &str) -> bool {
    let normalized = format!("{}\\", path.replace('/', "\\").to_ascii_lowercase());
    BLACKLISTED_SEGMENTS.iter().any(|seg| normalized.contains(seg))
}

/// Returns lower-is-better rank score (`None` when candidate does not match query).
pub fn score_search_candidate(name: &str, full_path: &str, query: &str) -> Option<i32> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return None;
    }
    let n = name.to_lowercase();
    if n == q {
        return Some(0);
    }
    if n.starts_with(&q) {
        return Some(1);
    }
    if let Some(pos) = n.find(&q) {
        return Some(5 + pos.min(10) as i32);
    }
    if let Some(sub) = ordered_subsequence_gap(&n, &q) {
        return Some(16 + sub.min(20));
    }
    let p = full_path.replace('/', "\\").to_lowercase();
    if let Some(pos) = p.find(&q) {
        return Some(40 + pos.min(200) as i32);
    }
    None
}

fn ordered_subsequence_gap(haystack: &str, needle: &str) -> Option<i32> {
    let mut h_chars = haystack.chars().enumerate();
    let mut last_idx: Option<usize> = None;
    let mut gaps: i32 = 0;
    for nc in needle.chars() {
        let mut found = None;
        for (idx, hc) in h_chars.by_ref() {
            if hc == nc {
                found = Some(idx);
                break;
            }
        }
        let idx = found?;
        if let Some(prev) = last_idx {
            gaps += (idx - prev - 1) as i32;
        }
        last_idx = Some(idx);
    }
    Some(gaps)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_and_validates_everything_queries() {
        assert_eq!(prepare_everything_query("  report  "), Ok("report".into()));
        assert_eq!(
            prepare_everything_query("  my report  "),
            Ok("\"my report\"".into())
        );
        assert_eq!(
            prepare_everything_query("foo:bar!\"baz|qux<>"),
            Ok("foobarbazqux".into())
        );
        assert_eq!(prepare_everything_query("   "), Err(SearchQueryError::Empty));
        assert_eq!(
            prepare_everything_query("*.rs"),
            Err(SearchQueryError::WildcardOrSeparator)
        );
        assert_eq!(
            prepare_everything_query("foo?bar"),
            Err(SearchQueryError::WildcardOrSeparator)
        );
        assert_eq!(
            prepare_everything_query("dir\\file"),
            Err(SearchQueryError::WildcardOrSeparator)
        );
        assert_eq!(
            prepare_everything_query("dir/file"),
            Err(SearchQueryError::WildcardOrSeparator)
        );
    }

    #[test]
    fn strictly_decodes_utf16_and_skips_unpaired_surrogates() {
        let valid: Vec<u16> = "hello\0world".encode_utf16().collect();
        assert_eq!(decode_utf16_strict(&valid), Some("hello".into()));
        let bad = [b'a' as u16, 0xD800, b'b' as u16];
        assert_eq!(decode_utf16_strict(&bad), None);
    }

    #[test]
    fn filters_blacklisted_directories() {
        assert!(is_blacklisted_search_path(r"C:\Users\me\AppData\Local\foo.db"));
        assert!(is_blacklisted_search_path(r"C:\ProgramData\Microsoft\Windows\Start Menu\a.lnk"));
        assert!(is_blacklisted_search_path(r"E:\proj\node_modules\pkg\index.js"));
        assert!(is_blacklisted_search_path(r"E:/proj/.git/config"));
        assert!(is_blacklisted_search_path(r"E:\proj\__pycache__\m.pyc"));
        assert!(!is_blacklisted_search_path(r"E:\proj\docs\report.md"));
    }

    #[test]
    fn ranks_exact_prefix_substring_subsequence_and_path_matches() {
        let exact = score_search_candidate("alpha", r"E:\alpha", "alpha").unwrap();
        let prefix = score_search_candidate("alpha-report.md", r"E:\alpha-report.md", "alpha").unwrap();
        let substr = score_search_candidate("my-alpha.md", r"E:\my-alpha.md", "alpha").unwrap();
        let subseq = score_search_candidate("a_l_p_h_a.md", r"E:\a_l_p_h_a.md", "alpha").unwrap();
        let path_hit = score_search_candidate("summary.txt", r"E:\docs\alpha-folder\summary.txt", "alpha").unwrap();
        assert!(exact < prefix);
        assert!(prefix < substr);
        assert!(substr < subseq);
        assert!(subseq < path_hit);
        assert_eq!(score_search_candidate("other.txt", r"E:\docs\other.txt", "alpha"), None);
    }

    #[test]
    fn sanitizes_aqs_filename_terms() {
        assert_eq!(
            sanitize_aqs_filename_term("  hello \"world\" \\foo/bar:baz*?<>|()~!\n\t  "),
            Some("hello world foobarbaz".into())
        );
        assert_eq!(sanitize_aqs_filename_term("report 2026.pdf"), Some("report 2026.pdf".into()));
        assert_eq!(sanitize_aqs_filename_term("   \"\"\\()!~*?:  "), None);
        assert_eq!(sanitize_aqs_filename_term("\0\r\n"), None);
    }
}
