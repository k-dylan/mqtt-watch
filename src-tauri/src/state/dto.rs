//! Pure DTO builders: message snapshots and export rows decorated from the raw
//! stored message with the current category rules / processing chain.
//!
//! Nothing here touches locks or storage; `AppState` calls these while holding
//! the core lock and only borrows the immutable rule/chain snapshots.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::buffer::{ProcessingCache, StoredMessage};
use crate::categories;
use crate::i18n;
use crate::models::{Category, MessageDto, ProcessingStatus, ProcessorStep};
use crate::processors::{self, ProcessingOutcome};
use crate::storage::ExportRow;

/// Run (or reuse the cached result of) the connection's processing chain for
/// one stored message. The cache is keyed by the chain signature, so changing
/// the chain invalidates it for every buffered message.
fn outcome_for(stored: &mut StoredMessage, chain: &[ProcessorStep]) -> ProcessingOutcome {
    if chain.is_empty() {
        return ProcessingOutcome::Original;
    }
    // The cached error text is localized, so a language switch must miss the
    // cache and re-run the chain in the new language.
    let signature = processors::chain_signature(chain) ^ i18n::cache_salt();
    if let Some(cache) = &stored.processing_cache {
        if cache.signature == signature {
            return cache.outcome.clone();
        }
    }
    let outcome = processors::run_chain(chain, &stored.payload);
    stored.processing_cache = Some(ProcessingCache {
        signature,
        outcome: outcome.clone(),
    });
    outcome
}

fn split_outcome(
    outcome: ProcessingOutcome,
) -> (ProcessingStatus, Option<String>, Option<Vec<u8>>) {
    match outcome {
        ProcessingOutcome::Original => (ProcessingStatus::Original, None, None),
        ProcessingOutcome::Ok(bytes) => (ProcessingStatus::Ok, None, Some(bytes)),
        ProcessingOutcome::Error(error) => (ProcessingStatus::Error, Some(error), None),
    }
}

pub(super) fn build_message_dto(
    stored: &mut StoredMessage,
    chain: &[ProcessorStep],
    categories: &[Category],
) -> MessageDto {
    let outcome = outcome_for(stored, chain);
    let (processing_status, processing_error, processed_payload) = split_outcome(outcome);
    MessageDto {
        id: stored.id,
        connection_id: stored.connection_id.clone(),
        received_at: stored.received_at,
        topic: stored.topic.clone(),
        qos: stored.qos,
        retain: stored.retain,
        payload_base64: STANDARD.encode(&stored.payload),
        payload_bytes: stored.payload.len(),
        category_ids: categories::resolve_category_ids(&stored.topic, categories),
        processing_status,
        processed_payload_base64: processed_payload
            .as_ref()
            .map(|bytes| STANDARD.encode(bytes)),
        processed_payload_bytes: processed_payload.as_ref().map(Vec::len),
        processing_error,
    }
}

/// Build one export row from a buffered message. Uses the same processing
/// outcome cache as `build_message_dto`; the original payload is cloned intact
/// and the connection name is the one current at export time.
pub(super) fn build_export_row(
    stored: &mut StoredMessage,
    connection_name: &str,
    chain: &[ProcessorStep],
) -> ExportRow {
    let outcome = outcome_for(stored, chain);
    let (processing_status, processing_error, processed_payload) = split_outcome(outcome);
    ExportRow {
        sequence: stored.id,
        received_at_ms: stored.received_at,
        connection_id: stored.connection_id.clone(),
        connection_name: connection_name.to_string(),
        topic: stored.topic.clone(),
        qos: stored.qos,
        retain: stored.retain,
        payload: stored.payload.clone(),
        processing_status,
        processing_error,
        processed_payload,
    }
}
