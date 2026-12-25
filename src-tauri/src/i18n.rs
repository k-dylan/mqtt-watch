//! Localized text for the user-facing backend messages.
//!
//! The interface language lives in [`crate::models::Preferences::language`].
//! `System` resolves to Simplified Chinese on Chinese systems and English
//! everywhere else. Validation, connection, processing and storage errors use
//! [`tr`] so they match the language the frontend is currently showing.
//!
//! Comments are intentionally not localized.

use std::sync::atomic::{AtomicU8, Ordering};

use crate::models::LanguagePreference;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Locale {
    ZhCn = 0,
    EnUs = 1,
}

const UNINITIALIZED: u8 = u8::MAX;
static LOCALE: AtomicU8 = AtomicU8::new(UNINITIALIZED);

/// The active locale. Lazily resolves the system language on first use, which
/// also covers messages emitted before the stored preferences are loaded.
pub fn current() -> Locale {
    match LOCALE.load(Ordering::Relaxed) {
        0 => Locale::ZhCn,
        1 => Locale::EnUs,
        _ => {
            let locale = resolve(LanguagePreference::System, system_language());
            set(locale);
            locale
        }
    }
}

pub fn set(locale: Locale) {
    LOCALE.store(locale as u8, Ordering::Relaxed);
}

/// Apply a stored preference, resolving `System` against the current OS
/// preferred language.
pub fn set_preference(preference: LanguagePreference) {
    set(resolve(preference, system_language()));
}

/// Pure resolution so tests can cover every preference without touching the
/// process-wide locale.
pub fn resolve(preference: LanguagePreference, system: Locale) -> Locale {
    match preference {
        LanguagePreference::ZhCn => Locale::ZhCn,
        LanguagePreference::EnUs => Locale::EnUs,
        LanguagePreference::System => system,
    }
}

/// First preferred system language decides: any Chinese variant maps to
/// Simplified Chinese; every other language maps to English (the two supported
/// interface languages).
pub fn locale_for_language_tag(tag: &str) -> Locale {
    if tag.to_ascii_lowercase().starts_with("zh") {
        Locale::ZhCn
    } else {
        Locale::EnUs
    }
}

/// Returns the localized variant of a message pair.
pub fn tr(zh: impl Into<String>, en: impl Into<String>) -> String {
    tr_for(current(), zh, en)
}

/// Locale-explicit variant for tests and pure helpers.
pub fn tr_for(locale: Locale, zh: impl Into<String>, en: impl Into<String>) -> String {
    match locale {
        Locale::ZhCn => zh.into(),
        Locale::EnUs => en.into(),
    }
}

/// Static variant for labels that are joined or stored as `&'static str`.
pub fn tr_static(zh: &'static str, en: &'static str) -> &'static str {
    match current() {
        Locale::ZhCn => zh,
        Locale::EnUs => en,
    }
}

/// A cache salt for localised derived text (processing errors are cached per
/// chain signature; switching language must invalidate that cache).
pub fn cache_salt() -> u64 {
    match current() {
        Locale::ZhCn => 0,
        Locale::EnUs => 1,
    }
}

#[cfg(all(not(test), target_os = "macos"))]
pub fn system_language() -> Locale {
    use objc2_foundation::NSLocale;

    let languages = NSLocale::preferredLanguages();
    let first = languages.firstObject();
    match first {
        Some(language) => locale_for_language_tag(&language.to_string()),
        None => Locale::EnUs,
    }
}

#[cfg(all(not(test), not(target_os = "macos")))]
pub fn system_language() -> Locale {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(value) = std::env::var(key) {
            if !value.is_empty() {
                return locale_for_language_tag(&value);
            }
        }
    }
    Locale::EnUs
}

#[cfg(test)]
pub fn system_language() -> Locale {
    // Tests must not depend on the developer machine's system language.
    Locale::ZhCn
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_preferences_win_over_system() {
        assert_eq!(
            resolve(LanguagePreference::ZhCn, Locale::EnUs),
            Locale::ZhCn
        );
        assert_eq!(
            resolve(LanguagePreference::EnUs, Locale::ZhCn),
            Locale::EnUs
        );
        assert_eq!(
            resolve(LanguagePreference::System, Locale::EnUs),
            Locale::EnUs
        );
        assert_eq!(
            resolve(LanguagePreference::System, Locale::ZhCn),
            Locale::ZhCn
        );
    }

    #[test]
    fn chinese_language_tags_resolve_to_simplified_chinese() {
        for tag in ["zh", "zh-CN", "zh-Hans", "zh_Hans_CN", "ZH-tw"] {
            assert_eq!(locale_for_language_tag(tag), Locale::ZhCn, "{tag}");
        }
        for tag in ["en", "en-US", "ja-JP", "fr-FR", ""] {
            assert_eq!(locale_for_language_tag(tag), Locale::EnUs, "{tag}");
        }
    }

    #[test]
    fn translations_follow_the_explicit_locale() {
        assert_eq!(tr_for(Locale::ZhCn, "中文", "English"), "中文");
        assert_eq!(tr_for(Locale::EnUs, "中文", "English"), "English");
    }
}
