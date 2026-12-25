//! MQTT topic filter validation, matching and category resolution.
//!
//! Filter syntax and matching follow MQTT 3.1.1 §4.7 (also used by MQTT 5):
//! `+` matches exactly one level, `#` matches the remaining levels (including
//! the parent level), and a filter starting with a wildcard does not match
//! topic names starting with `$`.

use crate::i18n::{current, tr, Locale};
use crate::models::Category;

/// A filter validation failure with a 1-based character position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterError {
    pub position: usize,
    pub message: String,
}

impl std::fmt::Display for FilterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match current() {
            Locale::ZhCn => write!(f, "第 {} 个字符处：{}", self.position, self.message),
            Locale::EnUs => write!(f, "At character {}: {}", self.position, self.message),
        }
    }
}

impl std::error::Error for FilterError {}

impl FilterError {
    fn new(position: usize, message: impl Into<String>) -> Self {
        Self {
            position,
            message: message.into(),
        }
    }
}

/// Validate an MQTT topic filter. Returns a positioned, human-readable error.
pub fn validate_filter(filter: &str) -> Result<(), FilterError> {
    if filter.is_empty() {
        return Err(FilterError::new(
            1,
            tr("filter 不能为空", "Filter cannot be empty"),
        ));
    }
    if filter.len() > 65_535 {
        return Err(FilterError::new(
            filter.chars().count(),
            tr(
                format!(
                    "filter 过长：UTF-8 编码后为 {} 字节，超过 65535 字节上限",
                    filter.len()
                ),
                format!(
                    "Filter is too long: {} bytes in UTF-8, over the 65,535-byte limit",
                    filter.len()
                ),
            ),
        ));
    }

    let chars: Vec<char> = filter.chars().collect();
    for (index, ch) in chars.iter().enumerate() {
        let position = index + 1;
        match ch {
            '\0' => {
                return Err(FilterError::new(
                    position,
                    tr(
                        "filter 不能包含空字符（U+0000）",
                        "Filter cannot contain a NUL character (U+0000)",
                    ),
                ));
            }
            '#' => {
                let is_last = index + 1 == chars.len();
                let starts_level = index == 0 || chars[index - 1] == '/';
                if !(is_last && starts_level) {
                    return Err(FilterError::new(
                        position,
                        tr(
                            "「#」只能作为最后一个层级单独出现（例如 sensors/#）",
                            "“#” must be alone in the last level (e.g. sensors/#)",
                        ),
                    ));
                }
            }
            '+' => {
                let starts_level = index == 0 || chars[index - 1] == '/';
                let ends_level = index + 1 == chars.len() || chars[index + 1] == '/';
                if !(starts_level && ends_level) {
                    return Err(FilterError::new(
                        position,
                        tr(
                            "「+」必须独占一个层级（例如 sensors/+/state）",
                            "“+” must occupy a whole level (e.g. sensors/+/state)",
                        ),
                    ));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Does `topic` match the MQTT topic filter `filter`?
///
/// An invalid filter never matches. Topic names containing wildcards or the
/// empty topic are treated as invalid and never match (brokers cannot deliver
/// them anyway).
pub fn filter_matches(filter: &str, topic: &str) -> bool {
    if validate_filter(filter).is_err() {
        return false;
    }
    if topic.is_empty() || topic.contains('+') || topic.contains('#') || topic.contains('\0') {
        return false;
    }
    // MQTT 3.1.1 §4.7.2: wildcard-leading filters don't match `$` topics.
    if topic.starts_with('$') && (filter.starts_with('+') || filter.starts_with('#')) {
        return false;
    }

    let mut topic_levels = topic.split('/');
    let mut current_topic_level = topic_levels.next();
    for filter_level in filter.split('/') {
        if filter_level == "#" {
            // The validator guarantees `#` is the final level. It matches the
            // remaining levels, including zero remaining levels ("a/#" ↔ "a").
            return true;
        }
        let Some(topic_level) = current_topic_level else {
            return false;
        };
        if filter_level != "+" && filter_level != topic_level {
            return false;
        }
        current_topic_level = topic_levels.next();
    }
    current_topic_level.is_none()
}

/// Resolve the categories a message belongs to under the current rules.
///
/// A category is included once when any of its filters matches; a message can
/// belong to multiple categories. Order follows the category list order.
pub fn resolve_category_ids(topic: &str, categories: &[Category]) -> Vec<String> {
    categories
        .iter()
        .filter(|category| {
            category
                .filters
                .iter()
                .any(|filter| filter_matches(filter, topic))
        })
        .map(|category| category.id.clone())
        .collect()
}

/// Validate a category color: exactly `#RRGGBB`.
pub fn validate_color(color: &str) -> Result<(), String> {
    let trimmed = color.trim();
    let bytes = trimmed.as_bytes();
    let valid = bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|byte| byte.is_ascii_hexdigit());
    if valid {
        Ok(())
    } else {
        Err(tr(
            format!("颜色「{color}」不合法：必须是 #RRGGBB 格式（6 位十六进制，例如 #2563eb）"),
            format!("Invalid color “{color}”: expected #RRGGBB (6 hex digits, e.g. #2563eb)"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn category(id: &str, filters: &[&str]) -> Category {
        Category {
            id: id.to_string(),
            name: id.to_string(),
            color: "#123456".to_string(),
            filters: filters.iter().map(|f| f.to_string()).collect(),
        }
    }

    #[test]
    fn valid_filters_are_accepted() {
        let valid = [
            "#",
            "+",
            "+/#",
            "a/#",
            "a/+/c",
            "/",
            "/+",
            "a//b",
            "a/b/",
            "+/+",
            "a/+/#",
            "$SYS/#",
            "$SYS/+/state",
            "sport/tennis/#",
            "a/+/b/#",
            "0",
            "中文/主题/#",
            "a b/c",
        ];
        for filter in valid {
            assert!(
                validate_filter(filter).is_ok(),
                "expected valid filter: {filter:?} -> {:?}",
                validate_filter(filter)
            );
        }
    }

    #[test]
    fn invalid_filters_report_position_and_reason() {
        let cases: &[(&str, usize, &str)] = &[
            ("", 1, "不能为空"),
            ("a/#/b", 3, "#"),
            ("a/b#", 4, "#"),
            ("#/a", 1, "#"),
            ("a/#b", 3, "#"),
            ("##", 1, "#"),
            ("a/#/", 3, "#"),
            ("foo/bar#", 8, "#"),
            ("a/b+", 4, "+"),
            ("a/+b", 3, "+"),
            ("a+b", 2, "+"),
            ("++", 1, "+"),
            ("a/++/b", 3, "+"),
            ("+a/b", 1, "+"),
            ("a/+ /b", 3, "+"),
            ("a\u{0}b", 2, "空字符"),
            ("sport/tennis+#", 13, "+"),
        ];
        for (filter, position, needle) in cases {
            let error = validate_filter(filter).unwrap_err();
            assert_eq!(error.position, *position, "filter {filter:?}: {error}");
            assert!(
                error.message.contains(needle),
                "filter {filter:?}: message {:?} missing {needle:?}",
                error.message
            );
            assert!(error.to_string().contains(&format!("第 {position} 个字符")));
        }
    }

    #[test]
    fn hash_matches_remaining_levels_and_parent() {
        assert!(filter_matches("#", "a"));
        assert!(filter_matches("#", "a/b"));
        assert!(filter_matches("#", "a/b/c"));
        assert!(filter_matches("#", "/"));
        assert!(filter_matches("a/#", "a"));
        assert!(filter_matches("a/#", "a/"));
        assert!(filter_matches("a/#", "a/b"));
        assert!(filter_matches("a/#", "a/b/c"));
        assert!(!filter_matches("a/#", "ab"));
        assert!(!filter_matches("a/#", "b/a"));
        assert!(!filter_matches("a/b/#", "a"));
        assert!(filter_matches("a/b/#", "a/b"));
        assert!(filter_matches("a/b/#", "a/b/c"));
    }

    #[test]
    fn plus_matches_exactly_one_level() {
        assert!(filter_matches("+", "a"));
        assert!(!filter_matches("+", "a/b"));
        assert!(!filter_matches("+", "/a"));
        assert!(filter_matches("+/+", "/a"));
        assert!(filter_matches("+/+", "/"));
        assert!(filter_matches("a/+/c", "a/b/c"));
        assert!(filter_matches("a/+/c", "a//c"));
        assert!(!filter_matches("a/+/c", "a/b/d"));
        assert!(!filter_matches("a/+/c", "a/b"));
        assert!(!filter_matches("a/+", "a"));
        assert!(filter_matches("a/+", "a/"));
        assert!(filter_matches("a/+", "a/b"));
        assert!(!filter_matches("a/+", "a/b/c"));
        assert!(filter_matches("/+", "/finance"));
        assert!(!filter_matches("/+", "finance"));
        assert!(!filter_matches("finance", "finance/"));
        assert!(!filter_matches("finance", "finance/extra"));
    }

    #[test]
    fn empty_levels_are_significant() {
        assert!(filter_matches("/", "/"));
        assert!(!filter_matches("/", ""));
        assert!(filter_matches("a//b", "a//b"));
        assert!(!filter_matches("a//b", "a/b"));
        assert!(filter_matches("a/+/b", "a//b"));
        assert!(filter_matches("a/b/", "a/b/"));
        assert!(!filter_matches("a/b/", "a/b"));
        assert!(filter_matches("/+", "/"));
    }

    #[test]
    fn dollar_topics_do_not_match_wildcard_leading_filters() {
        assert!(!filter_matches("#", "$SYS/broker/load"));
        assert!(!filter_matches("+/broker/load", "$SYS/broker/load"));
        assert!(!filter_matches("+/+", "$SYS/x"));
        assert!(filter_matches("$SYS/#", "$SYS/broker/load"));
        assert!(filter_matches("$SYS/+", "$SYS/broker"));
        assert!(filter_matches("$SYS/#", "$SYS"));
        assert!(!filter_matches("$SYS/#", "$OTHER/x"));
    }

    #[test]
    fn invalid_filters_never_match() {
        assert!(!filter_matches("", "a"));
        assert!(!filter_matches("a/#/b", "a/x/b"));
        assert!(!filter_matches("a+b", "a+b"));
    }

    #[test]
    fn category_resolution_supports_multiple_hits_and_uncategorized() {
        let categories = vec![
            category("alarm", &["factory/+/alarm"]),
            category("status", &["factory/#"]),
            category("everything-else", &["other/#", "factory/#"]),
            category("empty", &[]),
            category("sys", &["$SYS/#"]),
        ];

        // Matches alarm + status + everything-else; each category appears once.
        let ids = resolve_category_ids("factory/line1/alarm", &categories);
        assert_eq!(ids, vec!["alarm", "status", "everything-else"]);

        // Only status + everything-else.
        let ids = resolve_category_ids("factory/line1/state", &categories);
        assert_eq!(ids, vec!["status", "everything-else"]);

        // Only everything-else.
        let ids = resolve_category_ids("other/x", &categories);
        assert_eq!(ids, vec!["everything-else"]);

        // Matches nothing -> uncategorized (empty list).
        let ids = resolve_category_ids("unrelated/topic", &categories);
        assert!(ids.is_empty());

        // `$` wildcard rule applies to category rules too.
        let ids = resolve_category_ids("$SYS/broker/uptime", &categories);
        assert_eq!(ids, vec!["sys"]);
        assert!(resolve_category_ids("$SYS/broker/uptime", &[category("all", &["#"])]).is_empty());
    }

    #[test]
    fn category_order_follows_category_list_and_duplicate_filters_count_once() {
        let categories = vec![category("b", &["x/#", "x/+"]), category("a", &["x/#"])];
        assert_eq!(resolve_category_ids("x/y", &categories), vec!["b", "a"]);
    }

    #[test]
    fn color_validation_accepts_only_hash_rrggbb() {
        assert!(validate_color("#2563eb").is_ok());
        assert!(validate_color("#ABCDEF").is_ok());
        assert!(validate_color(" #0f0f0f ").is_ok());
        for bad in [
            "", "2563eb", "#12345", "#1234567", "#gggggg", "#12345g", "red",
        ] {
            assert!(
                validate_color(bad).is_err(),
                "expected invalid color: {bad:?}"
            );
        }
    }
}
