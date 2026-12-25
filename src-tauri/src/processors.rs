//! Processing chain validation and execution (gzip / base64 / hex).
//!
//! The chain is applied left to right, each step's output feeding the next.
//! The original payload is never mutated: on any failure the caller falls back
//! to the raw bytes and surfaces the error, which names the failing step.

use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::io::Read;

use base64::engine::general_purpose::{
    GeneralPurpose, STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD,
};
use base64::Engine;
use flate2::read::MultiGzDecoder;

use crate::i18n::tr;
use crate::models::{ProcessorKind, ProcessorStep, ProcessorStepInput};

/// Upper bound for one gzip step's decompressed output. gzip data is tiny for
/// highly compressible payloads, so an unbounded decoder is a zip-bomb / OOM
/// hazard; 32 MiB leaves ample room for real payloads while staying bounded.
pub const MAX_GZIP_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

/// Result of running the whole chain over one payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessingOutcome {
    /// No processing chain is configured; the raw payload is the only value.
    Original,
    /// The whole chain succeeded; the bytes are the final step's output.
    Ok(Vec<u8>),
    /// A step failed; the message is a displayable Chinese explanation that
    /// names the failing step and reason.
    Error(String),
}

/// Validate and normalize the wire form of a processing chain.
pub fn normalize_chain(input: &[ProcessorStepInput]) -> Result<Vec<ProcessorStep>, String> {
    let mut result = Vec::with_capacity(input.len());
    let mut seen: HashSet<String> = HashSet::new();
    for (index, step) in input.iter().enumerate() {
        let position = index + 1;
        let id = step.id.trim();
        if id.is_empty() {
            return Err(tr(
                format!("处理链第 {position} 步缺少步骤 id"),
                format!("Processing chain step {position} is missing a step id"),
            ));
        }
        if !seen.insert(id.to_string()) {
            return Err(tr(
                format!("处理链第 {position} 步的步骤 id「{id}」重复：步骤 id 必须唯一"),
                format!(
                    "Processing chain step {position} has duplicate step id “{id}”: step ids must be unique"
                ),
            ));
        }
        let shown_kind = step.kind.trim();
        let kind = ProcessorKind::parse(shown_kind).ok_or_else(|| {
            tr(
                format!(
                    "处理链第 {position} 步的类型「{}」不受支持（仅支持 gzip、base64、hex）",
                    step.kind
                ),
                format!(
                    "Processing chain step {position} has unsupported type “{}” (supported: gzip, base64, hex)",
                    step.kind
                ),
            )
        })?;
        result.push(ProcessorStep {
            id: id.to_string(),
            kind,
        });
    }
    Ok(result)
}

/// Validate a normalized processing chain (used when loading `state.json`).
pub fn validate_chain(chain: &[ProcessorStep]) -> Result<(), String> {
    let mut seen: HashSet<&str> = HashSet::new();
    for (index, step) in chain.iter().enumerate() {
        let position = index + 1;
        let id = step.id.trim();
        if id.is_empty() {
            return Err(tr(
                format!("处理链第 {position} 步缺少步骤 id"),
                format!("Processing chain step {position} is missing a step id"),
            ));
        }
        if !seen.insert(id) {
            return Err(tr(
                format!("处理链第 {position} 步的步骤 id「{id}」重复：步骤 id 必须唯一"),
                format!(
                    "Processing chain step {position} has duplicate step id “{id}”: step ids must be unique"
                ),
            ));
        }
    }
    Ok(())
}

/// Stable hash of a processing chain (ids + kinds, in order). Used to decide
/// whether a cached processing result is still valid.
pub fn chain_signature(chain: &[ProcessorStep]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    chain.len().hash(&mut hasher);
    for step in chain {
        step.id.hash(&mut hasher);
        step.kind.label().hash(&mut hasher);
    }
    hasher.finish()
}

/// Run the chain over `payload`, returning the outcome without mutating input.
pub fn run_chain(chain: &[ProcessorStep], payload: &[u8]) -> ProcessingOutcome {
    if chain.is_empty() {
        return ProcessingOutcome::Original;
    }

    let mut current = payload.to_vec();
    for (index, step) in chain.iter().enumerate() {
        let position = index + 1;
        let step_result = match step.kind {
            ProcessorKind::Gzip => decode_gzip(&current),
            ProcessorKind::Base64 => decode_base64(&current),
            ProcessorKind::Hex => decode_hex(&current),
        };
        match step_result {
            Ok(next) => current = next,
            Err(reason) => {
                let kind = step.kind.label();
                let id = step.id.trim();
                let step_label = if id.is_empty() {
                    tr(
                        format!("第 {position} 步 {kind}"),
                        format!("Step {position} {kind}"),
                    )
                } else {
                    tr(
                        format!("第 {position} 步 {kind}（步骤 id：{id}）"),
                        format!("Step {position} {kind} (step id: {id})"),
                    )
                };
                return ProcessingOutcome::Error(tr(
                    format!("{step_label} 处理失败：{reason}"),
                    format!("{step_label} failed: {reason}"),
                ));
            }
        }
    }
    ProcessingOutcome::Ok(current)
}

fn decode_gzip(input: &[u8]) -> Result<Vec<u8>, String> {
    decode_gzip_with_limit(input, MAX_GZIP_OUTPUT_BYTES)
}

/// Decompress gzip with an output cap. Reads at most `limit + 1` bytes so an
/// over-limit stream is rejected without allocating without bound. A result of
/// exactly `limit` bytes is accepted; `limit + 1` is an error.
fn decode_gzip_with_limit(input: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    // `MultiGzDecoder` handles both single-member gzip and concatenated
    // multiple gzip members (a valid gzip container).
    let mut decoder = MultiGzDecoder::new(input).take((limit as u64).saturating_add(1));
    let mut output = Vec::new();
    decoder.read_to_end(&mut output).map_err(|error| {
        tr(
            format!("gzip 解压失败：{error}"),
            format!("gzip decompression failed: {error}"),
        )
    })?;
    if output.len() > limit {
        return Err(tr(
            format!(
                "gzip 解压输出超过上限（{limit} 字节，约 {} MiB），已拒绝，避免解压炸弹占用过多内存",
                limit / (1024 * 1024)
            ),
            format!(
                "gzip output exceeds the limit ({limit} bytes, about {} MiB); rejected to avoid excessive memory use from a decompression bomb",
                limit / (1024 * 1024)
            ),
        ));
    }
    Ok(output)
}

fn display_byte(byte: u8) -> String {
    if byte.is_ascii_graphic() || byte == b' ' {
        format!("'{}'", byte as char)
    } else {
        format!("0x{byte:02X}")
    }
}

fn decode_base64(input: &[u8]) -> Result<Vec<u8>, String> {
    // Ignore ASCII whitespace anywhere in the input.
    let cleaned: Vec<u8> = input
        .iter()
        .copied()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }

    let url_safe = cleaned.iter().any(|b| *b == b'-' || *b == b'_');
    let standard_only = cleaned.iter().any(|b| *b == b'+' || *b == b'/');
    if url_safe && standard_only {
        let position = cleaned
            .iter()
            .position(|b| *b == b'+' || *b == b'/')
            .unwrap_or(0)
            + 1;
        return Err(tr(
            format!("第 {position} 个字符处混用了标准字母表（+ /）与 URL-safe 字母表（- _）"),
            format!(
                "At character {position}: standard alphabet (+ /) and URL-safe alphabet (- _) are mixed"
            ),
        ));
    }

    // `=` may only appear as the final one or two characters.
    if let Some(first_eq) = cleaned.iter().position(|b| *b == b'=') {
        if cleaned[first_eq..].iter().any(|b| *b != b'=') {
            return Err(tr(
                format!(
                    "第 {} 个字符 '=' 只能出现在末尾（填充字符不能夹在数据中间）",
                    first_eq + 1
                ),
                format!(
                    "At character {}: '=' may only appear at the end (padding cannot be in the middle)",
                    first_eq + 1
                ),
            ));
        }
        let pad_count = cleaned.len() - first_eq;
        if pad_count > 2 {
            return Err(tr(
                format!("末尾的 '=' 填充最多 2 个（实际 {pad_count} 个）"),
                format!("At most 2 trailing '=' padding characters allowed (got {pad_count})"),
            ));
        }
    }

    let padded = cleaned.last() == Some(&b'=');
    let engine: &GeneralPurpose = match (url_safe, padded) {
        (false, false) => &STANDARD_NO_PAD,
        (false, true) => &STANDARD,
        (true, false) => &URL_SAFE_NO_PAD,
        (true, true) => &URL_SAFE,
    };

    engine.decode(&cleaned).map_err(|error| match error {
        base64::DecodeError::InvalidByte(offset, byte) => tr(
            format!(
                "第 {} 个字符 {} 不是合法的 Base64 字符",
                offset + 1,
                display_byte(byte)
            ),
            format!(
                "At character {}: {} is not a valid Base64 character",
                offset + 1,
                display_byte(byte)
            ),
        ),
        base64::DecodeError::InvalidLength(len) => {
            tr(
                format!("有效字符数为 {len}，不满足 Base64 的长度要求（末尾应为 2–4 个有效字符）"),
                format!(
                    "Effective character count is {len}, which does not satisfy Base64 length rules (should end with 2–4 effective characters)"
                ),
            )
        }
        base64::DecodeError::InvalidLastSymbol { offset, symbol, .. } => tr(
            format!(
                "第 {} 个字符 {} 的末尾填充位不合法（输入可能被截断或损坏）",
                offset + 1,
                display_byte(symbol)
            ),
            format!(
                "At character {}: {} has invalid trailing padding bits (input may be truncated or corrupted)",
                offset + 1,
                display_byte(symbol)
            ),
        ),
        base64::DecodeError::InvalidPadding => {
            tr("填充字符 '=' 的数量或位置不合法", "Invalid number or placement of '=' padding characters")
        }
    })
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_hex(input: &[u8]) -> Result<Vec<u8>, String> {
    // Ignore ASCII whitespace, then an optional leading 0x / 0X prefix.
    let cleaned: Vec<u8> = input
        .iter()
        .copied()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let digits: &[u8] =
        if cleaned.len() >= 2 && cleaned[0] == b'0' && (cleaned[1] == b'x' || cleaned[1] == b'X') {
            &cleaned[2..]
        } else {
            &cleaned[..]
        };

    if !digits.len().is_multiple_of(2) {
        return Err(tr(
            format!("十六进制字符数为奇数（{} 位），必须为偶数位", digits.len()),
            format!(
                "Hex digit count is odd ({}), but must be even",
                digits.len()
            ),
        ));
    }

    let mut output = Vec::with_capacity(digits.len() / 2);
    for (pair_index, pair) in digits.chunks(2).enumerate() {
        let high = hex_value(pair[0]).ok_or_else(|| {
            tr(
                format!(
                    "第 {} 个有效字符 {} 不是十六进制字符（允许 0-9、a-f、A-F）",
                    pair_index * 2 + 1,
                    display_byte(pair[0])
                ),
                format!(
                    "At effective character {}: {} is not a hex digit (allowed: 0-9, a-f, A-F)",
                    pair_index * 2 + 1,
                    display_byte(pair[0])
                ),
            )
        })?;
        let low = hex_value(pair[1]).ok_or_else(|| {
            tr(
                format!(
                    "第 {} 个有效字符 {} 不是十六进制字符（允许 0-9、a-f、A-F）",
                    pair_index * 2 + 2,
                    display_byte(pair[1])
                ),
                format!(
                    "At effective character {}: {} is not a hex digit (allowed: 0-9, a-f, A-F)",
                    pair_index * 2 + 2,
                    display_byte(pair[1])
                ),
            )
        })?;
        output.push((high << 4) | low);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn step(id: &str, kind: ProcessorKind) -> ProcessorStep {
        ProcessorStep {
            id: id.to_string(),
            kind,
        }
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn gzip_step_decompresses_gzip_container() {
        let payload = gzip("hello gzip 世界".as_bytes());
        let outcome = run_chain(&[step("s1", ProcessorKind::Gzip)], &payload);
        assert_eq!(
            outcome,
            ProcessingOutcome::Ok("hello gzip 世界".as_bytes().to_vec())
        );
    }

    #[test]
    fn gzip_step_handles_concatenated_members() {
        let mut payload = gzip(b"hello ");
        payload.extend_from_slice(&gzip(b"world"));
        let outcome = run_chain(&[step("s1", ProcessorKind::Gzip)], &payload);
        assert_eq!(outcome, ProcessingOutcome::Ok(b"hello world".to_vec()));
    }

    #[test]
    fn empty_chain_is_original() {
        assert_eq!(run_chain(&[], b"anything"), ProcessingOutcome::Original);
    }

    #[test]
    fn base64_accepts_standard_url_safe_missing_padding_and_whitespace() {
        let cases: &[(&[u8], &[u8])] = &[
            (b"aGVsbG8=", b"hello"),
            (b"aGVsbG8", b"hello"),        // omitted padding
            (b" aGVs\nbG8= \t", b"hello"), // whitespace ignored
            (b"-_8=", &[0xFB, 0xFF]),      // URL-safe padded
            (b"-_8", &[0xFB, 0xFF]),       // URL-safe no padding
            (b"+/8=", &[0xFB, 0xFF]),      // standard padded
            (b"", b""),                    // empty stays empty
        ];
        for (input, expected) in cases {
            let outcome = run_chain(&[step("s", ProcessorKind::Base64)], input);
            assert_eq!(
                outcome,
                ProcessingOutcome::Ok(expected.to_vec()),
                "input {:?}",
                String::from_utf8_lossy(input)
            );
        }
    }

    #[test]
    fn base64_failures_name_the_problem() {
        let error = |input: &[u8]| match run_chain(&[step("s", ProcessorKind::Base64)], input) {
            ProcessingOutcome::Error(message) => message,
            other => panic!("expected error, got {other:?}"),
        };

        let message = error(b"aGVsbG8!"); // 8 chars, '!' invalid
        assert!(message.contains("第 1 步 base64"), "{message}");
        assert!(message.contains("第 8 个字符"), "{message}");
        assert!(message.contains("不是合法的 Base64 字符"), "{message}");

        let message = error(b"aGVsbG8==="); // too much padding
        assert!(message.contains("最多 2 个"), "{message}");

        let message = error(b"aG=VsbG8"); // '=' in the middle
        assert!(message.contains("只能出现在末尾"), "{message}");

        let message = error(b"aG+sbG8-"); // mixes standard (+) and url-safe (-)
        assert!(message.contains("混用"), "{message}");
        assert!(message.contains("第 3 个字符"), "{message}");

        let message = error(b"a"); // invalid length (one symbol)
        assert!(message.contains("长度要求"), "{message}");
        assert!(message.contains("第 1 步 base64"), "{message}");
    }

    #[test]
    fn hex_accepts_whitespace_prefix_and_case() {
        let cases: &[(&[u8], &[u8])] = &[
            (b"48 65 6c 6C 6F", b"Hello"),
            (b"0x48656c6c6f", b"Hello"),
            (b"0X48 65", b"He"),
            (b"  0x48\t65\n", b"He"),
            (b"00ff", &[0x00, 0xFF]),
            (b"", b""),
            (b"0x", b""),
        ];
        for (input, expected) in cases {
            let outcome = run_chain(&[step("s", ProcessorKind::Hex)], input);
            assert_eq!(
                outcome,
                ProcessingOutcome::Ok(expected.to_vec()),
                "input {:?}",
                String::from_utf8_lossy(input)
            );
        }
    }

    #[test]
    fn hex_failures_are_descriptive() {
        let error = |input: &[u8]| match run_chain(&[step("s", ProcessorKind::Hex)], input) {
            ProcessingOutcome::Error(message) => message,
            other => panic!("expected error, got {other:?}"),
        };

        let message = error(b"0x123");
        assert!(message.contains("第 1 步 hex"), "{message}");
        assert!(message.contains("奇数"), "{message}");

        let message = error(b"0x48zz");
        assert!(message.contains("第 3 个有效字符"), "{message}");
        assert!(message.contains("不是十六进制字符"), "{message}");

        // A second 0x is not a prefix and is rejected as a non-hex character.
        let message = error(b"0x0x48");
        assert!(message.contains("不是十六进制字符"), "{message}");
    }

    #[test]
    fn chain_runs_steps_left_to_right() {
        // Build payload = gzip(base64(hex("hello world"))) so [gzip, base64, hex]
        // decodes back to the original text.
        let final_bytes = b"hello world";
        let hex_text = final_bytes
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let base64_text = STANDARD.encode(hex_text.as_bytes());
        let payload = gzip(base64_text.as_bytes());

        let chain = [
            step("a", ProcessorKind::Gzip),
            step("b", ProcessorKind::Base64),
            step("c", ProcessorKind::Hex),
        ];
        assert_eq!(
            run_chain(&chain, &payload),
            ProcessingOutcome::Ok(final_bytes.to_vec())
        );

        // Reversing the order must fail at the first step and report it.
        let reversed = [
            step("c", ProcessorKind::Hex),
            step("b", ProcessorKind::Base64),
            step("a", ProcessorKind::Gzip),
        ];
        match run_chain(&reversed, &payload) {
            ProcessingOutcome::Error(message) => {
                assert!(message.contains("第 1 步 hex"), "{message}");
                assert!(message.contains("步骤 id：c"), "{message}");
            }
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[test]
    fn failure_in_middle_step_reports_step_and_reason() {
        // gzip -> "!!!" -> base64 fails at step 2.
        let payload = gzip(b"!!!");
        let chain = [
            step("first", ProcessorKind::Gzip),
            step("second", ProcessorKind::Base64),
        ];
        match run_chain(&chain, &payload) {
            ProcessingOutcome::Error(message) => {
                assert!(message.starts_with("第 2 步 base64"), "{message}");
                assert!(message.contains("步骤 id：second"), "{message}");
                assert!(message.contains("第 1 个字符"), "{message}");
            }
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[test]
    fn gzip_output_limit_accepts_exact_limit_and_rejects_one_byte_more() {
        let payload = gzip(b"0123456789");

        // Exactly at the limit is accepted.
        let outcome = decode_gzip_with_limit(&payload, 10).unwrap();
        assert_eq!(outcome, b"0123456789");

        // One byte over the limit is rejected; nothing beyond limit+1 is read.
        let message = decode_gzip_with_limit(&payload, 9).unwrap_err();
        assert!(message.contains("超过上限"), "{message}");
        assert!(message.contains("9 字节"), "{message}");

        // An empty gzip stream fits a zero-byte limit.
        let empty = gzip(b"");
        assert_eq!(decode_gzip_with_limit(&empty, 0).unwrap(), Vec::<u8>::new());

        // Corruption is still reported as a gzip failure, not as an over-limit.
        let message = decode_gzip_with_limit(b"not gzip", 10).unwrap_err();
        assert!(message.contains("gzip 解压失败"), "{message}");
    }

    #[test]
    fn gzip_step_rejects_a_zip_bomb_with_step_information() {
        // 33 MiB of zeros compresses to a few dozen KiB but would exceed the
        // 32 MiB output cap; verify run_chain surfaces the failing step and
        // that the default cap is actually enforced.
        let bomb = gzip(&vec![0u8; MAX_GZIP_OUTPUT_BYTES + 1]);
        assert!(bomb.len() < 200 * 1024, "test payload should stay small");
        let chain = [step("boom", ProcessorKind::Gzip)];
        match run_chain(&chain, &bomb) {
            ProcessingOutcome::Error(message) => {
                assert!(message.starts_with("第 1 步 gzip"), "{message}");
                assert!(message.contains("步骤 id：boom"), "{message}");
                assert!(message.contains("超过上限"), "{message}");
            }
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[test]
    fn gzip_of_non_gzip_data_fails_with_step_info() {
        let chain = [step("gunzip", ProcessorKind::Gzip)];
        match run_chain(&chain, b"plain text, not gzip") {
            ProcessingOutcome::Error(message) => {
                assert!(message.contains("第 1 步 gzip"), "{message}");
                assert!(message.contains("gzip 解压失败"), "{message}");
            }
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[test]
    fn chain_input_validation_rejects_bad_steps() {
        let ok = normalize_chain(&[
            ProcessorStepInput {
                id: "s1".into(),
                kind: "gzip".into(),
            },
            ProcessorStepInput {
                id: "s2".into(),
                kind: "base64".into(),
            },
            ProcessorStepInput {
                id: "s3".into(),
                kind: "hex".into(),
            },
        ])
        .unwrap();
        assert_eq!(ok.len(), 3);
        assert_eq!(ok[0].kind, ProcessorKind::Gzip);

        let error = normalize_chain(&[ProcessorStepInput {
            id: "s1".into(),
            kind: "rot13".into(),
        }])
        .unwrap_err();
        assert!(error.contains("第 1 步"), "{error}");
        assert!(error.contains("rot13"), "{error}");
        assert!(error.contains("不受支持"), "{error}");

        let error = normalize_chain(&[
            ProcessorStepInput {
                id: "same".into(),
                kind: "gzip".into(),
            },
            ProcessorStepInput {
                id: "same".into(),
                kind: "hex".into(),
            },
        ])
        .unwrap_err();
        assert!(error.contains("第 2 步"), "{error}");
        assert!(error.contains("重复"), "{error}");

        let error = normalize_chain(&[ProcessorStepInput {
            id: "   ".into(),
            kind: "gzip".into(),
        }])
        .unwrap_err();
        assert!(error.contains("缺少步骤 id"), "{error}");
    }

    #[test]
    fn chain_signature_changes_with_order_kind_and_id() {
        let a = [
            step("1", ProcessorKind::Gzip),
            step("2", ProcessorKind::Base64),
        ];
        let b = [
            step("2", ProcessorKind::Base64),
            step("1", ProcessorKind::Gzip),
        ];
        let c = [step("1", ProcessorKind::Gzip)];
        assert_ne!(chain_signature(&a), chain_signature(&b));
        assert_ne!(chain_signature(&a), chain_signature(&c));
        assert_eq!(chain_signature(&a), chain_signature(&a.clone()));
    }
}
